/**
 * 事件唤醒（第 19 项）的接口形状、文案拼装与新建表单的映射。接口见 server/control-plane/awb_cp/team/wakeups.py。
 * 行为照 Multica issues/components/wakeup-presentation.ts、wakeup-draft.ts。
 */
import type { TFunction } from 'i18next';

import { describeSchedule, scheduleSummary } from '../autopilots/autopilotData';
import { teamTimezone } from '../timezone';

export type WakeupKind = 'event' | 'at' | 'every' | 'cron';
export type WakeupSource = 'member' | 'employee' | 'system';

export type WakeupCondition =
  | { type: 'issue_field'; field: 'status'; value: string }
  | { type: 'issue_field'; field: 'assignee'; assignee_type: string; assignee_id: string }
  | { type: 'issue_field'; field: 'label'; label_id: string }
  | { type: 'issue_field'; field: 'property'; property_id: string; value: unknown }
  | { type: 'children_done'; stage?: number; each_stage?: boolean }
  | { type: 'pull_request'; event: 'checks_finished' | 'merged' | 'conflicts' }
  | { type: 'other_issue'; issue_id: string; state: 'done' | 'ended' | 'in_review' | 'blocked'; identifier?: string };

export interface Wakeup {
  id: string;
  space_id: string;
  issue_id: string;
  employee_id: string | null;
  employee_name: string;
  created_by: string | null;
  created_by_name: string;
  created_by_employee: boolean;
  source_employee_name: string;
  source: WakeupSource;
  kind: WakeupKind;
  mode: 'once' | 'continuous';
  event_types: string[];
  filter_actor_type: string | null;
  filter_actor_id: string | null;
  filter_actor_name: string;
  filter_employee_id: string | null;
  filter_employee_name: string;
  filter_run_id: string | null;
  interval_seconds: number | null;
  cron_expression: string | null;
  timezone: string;
  next_fire_at: string | null;
  condition: WakeupCondition | null;
  enabled: boolean;
  disabled_at: string | null;
  expires_at: string | null;
  expiry_seconds: number | null;
  on_timeout: 'end' | 'wake' | null;
  timed_out_at: string | null;
  system_rule: string | null;
  max_fires: number | null;
  fire_count: number;
  paused_reason: 'max_fires' | 'loop' | 'rate' | null;
  revision: number;
  last_run_id: string | null;
  last_run_status: string | null;
  last_error: string | null;
  last_checkin_note: string | null;
  created_at: string;
  updated_at: string;
  instruction?: string;
}

export interface WakeupRunRow {
  id: string;
  status: string;
  created_at: string;
  checkin_note: string;
  triggers: string[];
  commented: boolean;
}

export interface InventoryRow extends Wakeup {
  issue_identifier: string;
  issue_title: string;
  issue_status: string;
  issue_open: boolean;
  group: WakeupScope;
  run_status: string | null;
  run_id: string | null;
  runs_7d: number;
}

export type WakeupScope = 'active' | 'paused' | 'ended';

export interface Inventory {
  wakeups: InventoryRow[];
  total: number;
  counts: Record<WakeupScope, number>;
  /** 清单里出现过的被唤醒数字员工（筛选下拉用，不受其它筛选影响） */
  employees?: { id: string; name: string }[];
  offset: number;
  limit: number;
}

/** 唤醒指令字节上限（UTF-8），与 Server wakeups.INSTRUCTION_MAX 一致 */
export const WAKEUP_INSTRUCTION_MAX_BYTES = 12000;
/** 子任务全部结束规则的指令字节上限，与 Server triggers.CHILD_DONE_INSTRUCTION_MAX 一致 */
export const CHILD_DONE_INSTRUCTION_MAX_BYTES = 4000;
export const CHILD_DONE_ENABLED_SETTING = 'system_wakeup_child_done';
export const CHILD_DONE_INSTRUCTION_SETTING = 'system_wakeup_child_done_instruction';

export interface SystemChildDone {
  id: string | null;
  revision: number;
  enabled: boolean;
  space_enabled: boolean;
  instruction: string;
  default_instruction: string;
  customized: boolean;
  paused_reason: string | null;
  observed: {
    total: number;
    closed: number;
    stage?: number;
    next_stage?: number;
    all?: boolean;
    stages?: { stage: number; total: number; closed: number }[];
  };
  target: { type: string; id: string; name: string } | null;
  /** 为什么现在不会起运行（Multica blocked）；空串表示会唤醒 */
  blocked: '' | 'no_assignee' | 'member_assignee' | 'backlog';
  issue_closed: boolean;
}

/** 设置·唤醒页：内置指令原文、进行中的任务里单独改过子任务唤醒的个数、指令字节上限 */
export interface SpaceChildDone {
  builtin_instruction: string;
  customized: number;
  instruction_max_bytes: number;
}

export const spaceChildDonePath = (spaceId: string) =>
  `/team/v1/spaces/${encodeURIComponent(spaceId)}/system-wakeups/child_done`;
export const wakeupsPath = (issueId: string) => `/team/v1/issues/${encodeURIComponent(issueId)}/wakeups`;
export const wakeupPath = (issueId: string, id: string) => `${wakeupsPath(issueId)}/${encodeURIComponent(id)}`;
export const childDonePath = (issueId: string) =>
  `/team/v1/issues/${encodeURIComponent(issueId)}/system-wakeups/child_done`;

export const ACTIVE_RUN = ['queued', 'deferred', 'dispatched', 'running', 'waiting_local_directory'];
export const RUN_END_EVENTS = ['task.completed', 'task.failed', 'task.cancelled'];
/** 服务端能捕获的事件（与 wakeups.py EVENT_TYPES 同序） */
export const EVENT_TYPES = [
  'task.queued',
  'task.dispatched',
  'task.started',
  'task.deferred',
  'task.waiting_local_directory',
  'task.completed',
  'task.failed',
  'task.cancelled',
  'issue.updated',
  'issue.status_changed',
  'issue.assignee_changed',
  'issue.parent_changed',
  'issue.project_changed',
  'issue.labels_changed',
  'issue.properties_changed',
  'issue.metadata_changed',
  'comment.created',
  'comment.updated',
  'comment.deleted',
  'comment.resolved',
  'comment.unresolved',
  'reaction.added',
  'reaction.removed',
  'attachment.attached',
  'attachment.detached',
] as const;

export const isActiveRun = (status?: string | null) => !!status && ACTIVE_RUN.includes(status);

/** 当前组：开着的，或它起的运行还没结束（Multica isCurrentWakeup）。 */
export const isCurrentWakeup = (w: Wakeup) => w.enabled || isActiveRun(w.last_run_status);

export type RuleState =
  | 'issue_closed'
  | 'waiting'
  | 'scheduled'
  | 'paused'
  | 'timed_out'
  | 'disabled'
  | 'triggered'
  | 'expired'
  | 'inactive';

export function wakeupState(w: Wakeup, closed = false, now = Date.now()): RuleState {
  if (closed) return 'issue_closed';
  if (w.enabled) return w.kind === 'event' ? 'waiting' : 'scheduled';
  if (w.paused_reason) return 'paused';
  if (w.timed_out_at) return 'timed_out';
  if (w.disabled_at) return 'disabled';
  if (w.last_run_id) return 'triggered';
  if (w.kind === 'at' && w.next_fire_at && Date.parse(w.next_fire_at) <= now) return 'expired';
  return 'inactive';
}

/** 开关区该显示什么（Multica WakeupControl）。 */
export function controlKind(w: Wakeup, closed: boolean): 'switch' | 'withdraw' | 'reschedule' | 'resubscribe' {
  const status = w.last_run_status ?? '';
  const canDisable = !w.disabled_at && (w.enabled || ['queued', 'deferred'].includes(status));
  const consumed = !w.enabled && w.mode === 'once' && (!w.disabled_at || !!w.last_run_id);
  const expired = w.kind === 'at' && (!w.next_fire_at || Date.parse(w.next_fire_at) <= Date.now());
  const needsRearm = !w.enabled && (consumed || expired);
  if (w.enabled || (!needsRearm && !canDisable) || closed) return 'switch';
  if (canDisable) return 'withdraw';
  return w.kind === 'at' ? 'reschedule' : 'resubscribe';
}

/** 按 Team 时区（个人资料里选的，没选是系统时区）显示，照 Multica wakeup-presentation */
export function formatTime(value: string, locale?: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  const now = new Date();
  const timeZone = teamTimezone();
  const day = (d: Date) => d.toLocaleDateString('en-CA', { timeZone });
  const sameDay = day(date) === day(now);
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    ...(sameDay ? {} : { month: 'short', day: 'numeric' }),
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  }).format(date);
}

/** 一次未被回应的等待还剩多久；已过时返回 null（Multica wakeup-presentation remaining）。 */
export function remainingText(t: TFunction, value: string, now = Date.now()): string | null {
  const ms = Date.parse(value) - now;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  const days = Math.floor(ms / day);
  const hours = Math.floor((ms % day) / hour);
  if (days >= 3) return t('remaining_days', { days });
  if (days >= 1) return t('remaining_days_hours', { days, hours });
  if (hours >= 1) return t('remaining_hours', { hours });
  return t('remaining_minutes', { minutes: Math.max(1, Math.ceil(ms / minute)) });
}

/** 行摘要里的「何时结束」：相对等待读成剩余时间，周期规则的截止日读成「至 日期」。 */
function endingText(t: TFunction, w: Wakeup): string | null {
  if (!w.enabled || !w.expires_at) return null;
  if (w.kind === 'event' || w.expiry_seconds) return remainingText(t, w.expires_at);
  const date = new Intl.DateTimeFormat(undefined, { timeZone: teamTimezone(), month: 'short', day: 'numeric' }).format(
    new Date(w.expires_at),
  );
  return t('until_date', { date });
}

/** 行的第二行：叫醒谁、一次还是持续（定时规则读成状态 / 下次时间）、还剩多久。 */
export function rowSummary(t: TFunction, w: Wakeup, closed: boolean): string {
  const key = wakeupState(w, closed);
  const state = key === 'scheduled' && w.next_fire_at ? t('next_at', { time: formatTime(w.next_fire_at) }) : t(`rule_states.${key}`);
  const eventLike = w.kind === 'event' || w.kind === 'at';
  return [
    t('wake_agent', { agent: w.employee_name }),
    eventLike ? t(w.mode === 'once' ? 'once' : 'continuous') : state,
    !w.enabled && eventLike ? state : null,
    closed ? null : endingText(t, w),
  ]
    .filter(Boolean)
    .join(' · ');
}

type Names = (type: string | null | undefined, id: string | null | undefined) => string;

/** 条件里的状态 key、标签 / 属性 id、负责人 id 读成名字；查不到时原样显示。 */
export interface ConditionNames {
  actor?: Names;
  status?: (key: string) => string;
  label?: (id: string) => string | undefined;
  property?: (id: string, value: unknown) => { name: string; value: string } | undefined;
}

type FieldCondition = Extract<WakeupCondition, { type: 'issue_field' }>;

/** 「任务字段」条件的翻译参数与键后缀；describeTrigger / waitingText 共用。 */
function fieldCondition(c: FieldCondition, names: ConditionNames): [string, Record<string, string>] {
  if (c.field === 'status') return ['status', { status: names.status?.(c.value) || c.value }];
  if (c.field === 'assignee')
    return ['assignee', { name: names.actor?.(c.assignee_type, c.assignee_id) || c.assignee_id }];
  if (c.field === 'label') return ['label', { label: names.label?.(c.label_id) || c.label_id }];
  const p = names.property?.(c.property_id, c.value);
  return ['property', { property: p?.name || c.property_id, value: p?.value ?? String(c.value) }];
}

/** linked-PR 条件的事件 → 文案 key（cond 是「当……时」，wait 是侧栏的「等……」）。 */
export const PR_EVENT_KEY = {
  checks_finished: { cond: 'cond.pr_checks', wait: 'wait.pr_checks' },
  merged: { cond: 'cond.pr_merged', wait: 'wait.pr_merged' },
  conflicts: { cond: 'cond.pr_conflicts', wait: 'wait.pr_conflicts' },
} as const;

/** 规则的触发条件读成一句话（「当……时」）。 */
export function describeTrigger(t: TFunction, w: Wakeup, names: ConditionNames = {}): string {
  const c = w.condition;
  if (c) {
    switch (c.type) {
      case 'issue_field': {
        const [key, args] = fieldCondition(c, names);
        return t(`cond.${key}`, args);
      }
      case 'children_done':
        return c.stage ? t('cond.children_stage', { stage: c.stage }) : t('cond.children_all');
      case 'pull_request':
        return t(PR_EVENT_KEY[c.event].cond);
      case 'other_issue':
        return t(`cond.other_${c.state}`, { issue: c.identifier || t('cond.another_issue') });
    }
  }
  if (w.kind === 'every') {
    const s = w.interval_seconds ?? 0;
    if (s === 3600) return t('hourly');
    if (s % 3600 === 0) return t('every_hours', { hours: s / 3600 });
    return t('every_minutes', { minutes: Math.round(s / 60) });
  }
  if (w.kind === 'cron') {
    if (w.cron_expression === '0 9 * * *') return t('daily');
    if (w.cron_expression === '0 9 * * 1-5') return t('weekdays');
    // 其余和自动化页同一套人话（「每年 1 月 1 日 09:00 · 上海」），超出人话模型的 cron 原样给出
    const ta = ((key: string, opts?: Record<string, unknown>) => t(key, { ...opts, ns: 'teamAutopilots' })) as TFunction;
    return describeSchedule(ta, w.cron_expression)
      ? scheduleSummary(ta, w.cron_expression, w.timezone)
      : `${w.cron_expression} · ${w.timezone}`;
  }
  if (w.kind === 'at') return w.next_fire_at ? t('at_time', { time: formatTime(w.next_fire_at) }) : t('scheduled_time');
  const events = w.event_types ?? [];
  const runAgent = w.filter_employee_name || t('agent_subject');
  if (events.length === RUN_END_EVENTS.length && RUN_END_EVENTS.every((e) => events.includes(e)))
    return t('conditions.run_end', { agent: runAgent });
  const first = events[0] ? eventLabel(t, events[0], runAgent) : '';
  const label = events.length > 1 ? `${first} ${t('more_events', { count: events.length - 1 })}` : first;
  return w.filter_actor_type ? t('by_actor', { condition: label, agent: w.filter_actor_name || w.filter_actor_id }) : label;
}

/** 一句话说任务在等什么（卡片小标、标题 chip；Multica wakeup-presentation 的 waiting）。 */
export function waitingText(t: TFunction, w: Wakeup, names: ConditionNames = {}): string {
  const c = w.condition;
  if (c) {
    switch (c.type) {
      case 'issue_field': {
        const [key, args] = fieldCondition(c, names);
        return t(`wait.${key}`, args);
      }
      case 'children_done':
        return c.stage ? t('wait.children_stage', { stage: c.stage }) : t('wait.children_all');
      case 'pull_request':
        return t(PR_EVENT_KEY[c.event].wait);
      case 'other_issue':
        return t(`wait.other_${c.state}`, { issue: c.identifier || t('cond.another_issue') });
    }
  }
  if (w.kind !== 'event') {
    return w.next_fire_at
      ? t('wait.time', { time: formatTime(w.next_fire_at), agent: w.employee_name })
      : describeTrigger(t, w, names);
  }
  const events = w.event_types ?? [];
  if (events.length === 1 && events[0] === 'comment.created') {
    return w.filter_actor_type
      ? t('wait.reply_from', { name: w.filter_actor_name || names.actor?.(w.filter_actor_type, w.filter_actor_id) })
      : t('wait.reply_any');
  }
  if (events.length > 0 && events.every((e) => RUN_END_EVENTS.includes(e))) {
    return w.filter_employee_name ? t('wait.run_end', { agent: w.filter_employee_name }) : t('wait.run_end_any');
  }
  return t('wait.event');
}

/** 这条规则在等 `userId` 本人回复：只等评论事件，且指定的回复人就是他（卡片上写青色的「等你回复」） */
export function awaitsReplyFrom(w: Wakeup, userId: string | null | undefined): boolean {
  const events = w.event_types ?? [];
  return (
    !!userId && w.kind === 'event' && !w.condition && events.length === 1 && events[0] === 'comment.created' &&
    w.filter_actor_type === 'member' && w.filter_actor_id === userId
  );
}

/** 标题里的整句：「<数字员工> 在等……」；定时规则本身已带名字。 */
export function wakeupHeadline(t: TFunction, w: Wakeup, names: ConditionNames = {}): string {
  return w.kind !== 'event' && w.next_fire_at
    ? waitingText(t, w, names)
    : t('wait.header', { agent: w.employee_name, what: waitingText(t, w, names) });
}

export function eventLabel(t: TFunction, event: string, agent?: string): string {
  // 文案键照 Multica wakeup-presentation：task.* 用 run_* 的文案
  const key = `conditions.${event.replace(/^task\./, 'run.').replace('.', '_')}`;
  const text = t(key, { agent: agent || t('agent_subject') });
  return text === key ? t('unknown_event', { event }) : text;
}

// ---------------------------------------------------------------------------
// 新建表单（照 Multica wakeup-draft.ts）
// ---------------------------------------------------------------------------

export type DraftCondition =
  | 'at'
  | 'recurring'
  | 'reply'
  | 'field'
  | 'run_end'
  | 'children'
  | 'pull_request'
  | 'other_issue'
  | 'custom';
export type DraftField = 'status' | 'assignee' | 'label' | 'property';
export type OtherIssueState = 'done' | 'ended' | 'in_review' | 'blocked';
export const WAIT_DAYS = [1, 3, 7, 30] as const;
export const MAX_FIRES = [5, 10, 20, 50] as const;
/** 属性条件按值全等比较，只有存标量值的类型才可能命中 */
export const PROPERTY_CONDITION_TYPES = ['text', 'number', 'select', 'checkbox', 'date', 'url'] as const;

export interface WakeupDraft {
  condition: DraftCondition | null;
  atPreset: '10m' | '1h' | 'tomorrow' | 'custom';
  /** datetime-local，按本机时区读 */
  atCustom: string;
  recurrence: 'hourly' | 'daily' | 'weekdays';
  /** date，规则在那一天本地 23:59:59 结束 */
  until: string;
  /** null = 任何人 */
  replyActor: { type: 'member' | 'employee'; id: string } | null;
  /** '' = 任意数字员工 */
  runEmployeeId: string;
  events: string[];
  field: DraftField;
  /** 状态 key、标签 id 或属性 id，看 field */
  fieldTarget: string;
  /** 属性的值；单选属性存选项 id */
  fieldValue: string;
  assignee: { type: 'member' | 'employee' | 'squad'; id: string } | null;
  /** null = 全部子任务 */
  stage: number | null;
  prEvent: 'checks_finished' | 'merged' | 'conflicts';
  otherIssue: { id: string; identifier: string } | null;
  otherState: OtherIssueState;
  employeeId: string;
  instruction: string;
  mode: 'once' | 'continuous';
  maxFires: number;
  waitDays: number;
  onTimeout: 'wake' | 'end';
  timezone: string;
}

export type DraftError =
  | 'missing_condition'
  | 'missing_value'
  | 'missing_issue'
  | 'missing_agent'
  | 'missing_events'
  | 'until_missing'
  | 'instruction_invalid'
  | 'instruction_too_long'
  | 'future_time'
  | 'until_future';

const pad = (n: number) => String(n).padStart(2, '0');
export const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export function emptyDraft(employeeId: string, timezone: string, now = new Date()): WakeupDraft {
  const until = new Date(now);
  until.setDate(until.getDate() + 7);
  return {
    condition: null,
    atPreset: '1h',
    atCustom: '',
    recurrence: 'daily',
    until: localDate(until),
    replyActor: null,
    runEmployeeId: '',
    events: [],
    field: 'status',
    fieldTarget: '',
    fieldValue: '',
    assignee: null,
    stage: null,
    prEvent: 'checks_finished',
    otherIssue: null,
    otherState: 'done',
    employeeId,
    instruction: '',
    mode: 'once',
    maxFires: 20,
    waitDays: 7,
    onTimeout: 'wake',
    timezone,
  };
}

export const isEventCondition = (c: DraftCondition | null) => !!c && c !== 'at' && c !== 'recurring';

/** 唤醒的就是任务负责人、又在等成员的评论：成员评论本来就会起运行，这条规则只会并进那一次。 */
export function wakesAssigneeOnComments(d: Pick<WakeupDraft, 'condition' | 'replyActor' | 'events' | 'employeeId'>, assigneeEmployeeId: string): boolean {
  if (!assigneeEmployeeId || d.employeeId !== assigneeEmployeeId) return false;
  if (d.condition === 'reply') return d.replyActor?.type !== 'employee';
  return d.condition === 'custom' && d.events.includes('comment.created');
}

/** 属性值按属性类型转成存储形态：勾选框是布尔，数字是数字，其余是字符串 */
export function propertyConditionValue(type: string | undefined, raw: string): unknown {
  if (type === 'checkbox') return raw === 'true';
  if (type === 'number') {
    const n = Number(raw);
    return raw.trim() !== '' && Number.isFinite(n) ? n : raw;
  }
  return raw;
}

/** 由服务端按任务当前状态判断的条件（`condition` 字段）；不是这类条件时返回 null。 */
function platformCondition(d: WakeupDraft, propertyType?: string): { condition: WakeupCondition } | { error: DraftError } | null {
  switch (d.condition) {
    case 'field':
      if (d.field === 'assignee') {
        return d.assignee
          ? { condition: { type: 'issue_field', field: 'assignee', assignee_type: d.assignee.type, assignee_id: d.assignee.id } }
          : { error: 'missing_value' };
      }
      if (!d.fieldTarget) return { error: 'missing_value' };
      if (d.field === 'status') return { condition: { type: 'issue_field', field: 'status', value: d.fieldTarget } };
      if (d.field === 'label') return { condition: { type: 'issue_field', field: 'label', label_id: d.fieldTarget } };
      if (!d.fieldValue.trim()) return { error: 'missing_value' };
      return {
        condition: {
          type: 'issue_field',
          field: 'property',
          property_id: d.fieldTarget,
          value: propertyConditionValue(propertyType, d.fieldValue.trim()),
        },
      };
    case 'children':
      return { condition: d.stage ? { type: 'children_done', stage: d.stage } : { type: 'children_done' } };
    case 'pull_request':
      return { condition: { type: 'pull_request', event: d.prEvent } };
    case 'other_issue':
      return d.otherIssue
        ? { condition: { type: 'other_issue', issue_id: d.otherIssue.id, state: d.otherState } }
        : { error: 'missing_issue' };
    default:
      return null;
  }
}

/** 把表单选择映射成创建接口的请求体；服务端会再校验一遍。 */
export function buildWakeupInput(
  d: WakeupDraft,
  now = new Date(),
  propertyType?: string,
): { input: Record<string, unknown> } | { error: DraftError } {
  if (!d.condition) return { error: 'missing_condition' };
  if (!d.employeeId) return { error: 'missing_agent' };
  const instruction = d.instruction.trim();
  if (!instruction) return { error: 'instruction_invalid' };
  if (new TextEncoder().encode(instruction).length > WAKEUP_INSTRUCTION_MAX_BYTES) return { error: 'instruction_too_long' };
  const base = { employee_id: d.employeeId, instruction };
  if (d.condition === 'at') {
    let at: Date;
    if (d.atPreset === '10m') at = new Date(now.getTime() + 10 * 60_000);
    else if (d.atPreset === '1h') at = new Date(now.getTime() + 60 * 60_000);
    else if (d.atPreset === 'tomorrow') {
      at = new Date(now);
      at.setDate(at.getDate() + 1);
      at.setHours(9, 0, 0, 0);
    } else at = new Date(d.atCustom);
    if (!Number.isFinite(at.getTime()) || at.getTime() <= now.getTime()) return { error: 'future_time' };
    return { input: { ...base, kind: 'at', mode: 'once', at: at.toISOString() } };
  }
  if (d.condition === 'recurring') {
    if (!d.until) return { error: 'until_missing' };
    const end = new Date(`${d.until}T23:59:59`);
    if (!Number.isFinite(end.getTime()) || end.getTime() <= now.getTime()) return { error: 'until_future' };
    const schedule =
      d.recurrence === 'hourly'
        ? { kind: 'every', interval_seconds: 3600 }
        : { kind: 'cron', cron_expression: d.recurrence === 'daily' ? '0 9 * * *' : '0 9 * * 1-5', timezone: d.timezone };
    return { input: { ...base, ...schedule, mode: 'continuous', expires_at: end.toISOString() } };
  }
  const input: Record<string, unknown> = {
    ...base,
    kind: 'event',
    mode: d.mode,
    expires_in_seconds: d.waitDays * 86400,
    on_timeout: d.onTimeout,
  };
  if (d.mode === 'continuous') input.max_fires = d.maxFires;
  const platform = platformCondition(d, propertyType);
  if (platform && 'error' in platform) return { error: platform.error };
  if (platform) {
    input.condition = platform.condition;
  } else if (d.condition === 'reply') {
    input.event_types = ['comment.created'];
    if (d.replyActor) {
      input.filter_actor_type = d.replyActor.type;
      input.filter_actor_id = d.replyActor.id;
    }
  } else if (d.condition === 'run_end') {
    input.event_types = RUN_END_EVENTS;
    if (d.runEmployeeId) input.filter_employee_id = d.runEmployeeId;
  } else {
    if (d.events.length === 0) return { error: 'missing_events' };
    input.event_types = d.events;
  }
  return { input };
}
