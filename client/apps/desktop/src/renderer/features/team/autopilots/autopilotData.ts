/**
 * 自动化页面共用的数据：控制面 `awb_cp/team/autopilots.py` 的视图类型、路径、模板、
 * webhook 地址（token 只在创建 / 重新生成时返回一次，本次打开期间记在内存里），以及错误文案。
 */
import type { TFunction } from 'i18next';
import { useEffect, useState } from 'react';

import { decodeTeamError } from '../api';
import { preferredTimezone } from '../timezone';

export type AutopilotStatus = 'active' | 'paused' | 'archived';
export type ExecutionMode = 'create_issue' | 'run_only';
export type AssigneeType = 'employee' | 'squad';

export type PayloadOperator = 'equals' | 'not_equals' | 'contains' | 'in' | 'exists';
type PayloadScalar = string | number | boolean;

export interface PayloadCondition {
  path: string;
  op: PayloadOperator;
  value?: PayloadScalar;
  values?: PayloadScalar[];
  ignore_case?: boolean;
}

export interface EventFilter {
  event: string;
  actions?: string[];
  conditions?: PayloadCondition[];
}

export interface AutopilotTrigger {
  id: string;
  autopilot_id: string;
  kind: 'schedule' | 'webhook';
  enabled: boolean;
  label: string;
  cron_expression: string | null;
  timezone: string | null;
  next_run_at: string | null;
  last_fired_at: string | null;
  has_webhook_token: boolean;
  webhook_token_hint: string | null;
  has_signing_secret: boolean;
  signing_secret_hint: string | null;
  event_filters: EventFilter[];
  created_at: string;
  /** 只在创建 / 重新生成的响应里出现 */
  webhook_token?: string;
  webhook_path?: string;
}

export interface Person {
  user_id: string;
  name: string;
}

export interface Autopilot {
  id: string;
  space_id: string;
  title: string;
  description: string;
  assignee_type: AssigneeType;
  assignee_id: string;
  assignee_name: string;
  status: AutopilotStatus;
  pause_reason: string | null;
  execution_mode: ExecutionMode;
  issue_title_template: string | null;
  project_id: string | null;
  project_title: string | null;
  subscribers: Person[];
  collaborators: Person[];
  created_by: string;
  creator_name: string;
  /** 数字员工在对话里代建的：是哪名员工（创建者仍是它的主人） */
  created_via_employee_id?: string | null;
  created_via_employee_name?: string | null;
  triggers: AutopilotTrigger[];
  next_run_at: string | null;
  last_run_at: string | null;
  last_run_status: string | null;
  /** 上次运行建出的任务（列表点「上次运行」去这里） */
  last_run_issue_id?: string | null;
  last_run_failure_reason?: string | null;
  last_run_failure_code?: string | null;
  /** 上次运行还在跑（含刚点了「重试」） */
  last_run_active?: boolean;
  created_at: string;
  updated_at: string;
  can_write?: boolean;
  can_manage_access?: boolean;
  /** 详情接口才带：最近的规则版本（改执行方 / 状态 / 模式 / Runbook / 标题模板 / 触发器） */
  rule_versions?: RuleVersion[];
}

export interface RuleVersion {
  id: string;
  created_at: string;
  actor_type: 'member' | 'system' | 'employee';
  actor_name: string;
  /** 员工代主人操作时的主人 */
  on_behalf_of_name?: string | null;
  changed: string[];
  /** 改完之后的执行方、状态、模式 */
  config_summary?: { status?: AutopilotStatus };
}

export interface AutopilotRun {
  id: string;
  autopilot_id: string;
  trigger_id: string | null;
  source: 'schedule' | 'manual' | 'webhook';
  status: 'issue_created' | 'running' | 'completed' | 'failed' | 'skipped' | 'ignored' | 'rejected';
  issue_id: string | null;
  issue_identifier: string | null;
  issue_title: string | null;
  run_id: string | null;
  run_status: string | null;
  result: string | null;
  planned_at: string | null;
  dedupe_key: string | null;
  event: string;
  failure_reason: string | null;
  /** 「已跳过」的稳定原因编码（invocation_not_allowed …），认不出或不是跳过的是 null */
  reason_code?: string | null;
  /** 失败的任务运行的失败分类（environment_prepare_failed …），没有就是 null */
  failure_code?: string | null;
  /** 能重试时是任务上最后失败的那次运行（走任务页同一个 /runs/{id}/retry） */
  retry_run_id?: string | null;
  /** 这条是重放出来的投递时，指向原投递的 id */
  replayed_from?: string | null;
  triggered_at: string;
  completed_at: string | null;
  /** 各次尝试（最初那次 + 自动重试 + 手动重试），按时间先后 */
  attempts: RunAttempt[];
  /** 最近一次尝试的时间（运行历史的时间列） */
  last_attempt_at?: string;
  /** 还在跑（含刚点了「重试」） */
  active?: boolean;
  /** Webhook 收到的信封 {event, eventPayload, request}；其余来源一般为空 */
  trigger_payload?: unknown;
  /** 以下是 Webhook 投递：签名结果、回给发送方的响应码、收到几次（同一去重键再来 +1）、最近一次收到 */
  signature_status?: 'not_required' | 'valid' | 'invalid' | 'missing' | null;
  response_status?: number | null;
  attempt_count?: number | null;
  last_received_at?: string | null;
}

/** 单条投递详情（GET /autopilots/{id}/runs/{run_id}）：再带上请求头、原始请求体、响应体；早先的投递没存，为空 */
export interface AutopilotDelivery extends AutopilotRun {
  selected_headers: Record<string, string | boolean> | null;
  payload_condition_failure?: {
    filter_index: number;
    condition_index: number;
    condition: PayloadCondition;
    actual_values: string[];
    missing: boolean;
    truncated: boolean;
  } | null;
  raw_body: string | null;
  response_body: string | null;
}

export interface RunAttempt {
  run_id: string;
  status: string;
  at: string;
  completed_at: string | null;
  failure_code: string | null;
  failure_reason: string | null;
}

export const autopilotsPath = (spaceId: string) => `/team/v1/spaces/${encodeURIComponent(spaceId)}/autopilots`;
export const autopilotPath = (id: string) => `/team/v1/autopilots/${encodeURIComponent(id)}`;
export const cronPreviewPath = (spaceId: string) => `${autopilotsPath(spaceId)}/cron-preview`;

/** 投递能不能重放：签名失败的、它的运行还在排队的不行（Multica ReplayAutopilotDelivery） */
export const canReplay = (d: AutopilotRun) =>
  d.source === 'webhook' && d.status !== 'rejected' && !['queued', 'deferred'].includes(d.run_status ?? '');

/** 投递记录里不算「运行」的两种 */
export const DELIVERY_ONLY = new Set(['ignored', 'rejected']);

/** 运行历史把「已跳过」拆出来折成一行（照 Multica RunHistoryList）；两边各保持原来的先后 */
export function splitSkipped(history: AutopilotRun[]): { visible: AutopilotRun[]; skipped: AutopilotRun[] } {
  return { visible: history.filter((r) => r.status !== 'skipped'), skipped: history.filter((r) => r.status === 'skipped') };
}

/** 空状态模板（Multica autopilots-page TEMPLATES），名称、简介、Runbook 在文案里 */
export const TEMPLATES = [
  { id: 'daily_news', cron: '0 9 * * *' },
  { id: 'pr_review', cron: '0 10 * * 1-5' },
  { id: 'bug_triage', cron: '0 9 * * 1-5' },
  { id: 'weekly_progress', cron: '0 17 * * 1' },
  { id: 'dependency_audit', cron: '0 8 * * 1' },
  { id: 'documentation_check', cron: '0 14 * * 1' },
] as const;
export type TemplateId = (typeof TEMPLATES)[number]['id'];

/** 状态文字的颜色：启用绿、暂停黄，其余灰（列表和详情页头共用） */
export const STATUS_TEXT: Record<string, string> = {
  active: 'text-[var(--diff-add-fg)]',
  paused: 'text-[var(--warning-fg)]',
};

export const DEFAULT_TIMEZONE = 'Asia/Shanghai';

/** Windows「北京，重庆，香港特别行政区，乌鲁木齐」等报出来的同一时区，统一成上海 */
const SHANGHAI_ALIASES = new Set(['Asia/Hong_Kong', 'Asia/Macau', 'Asia/Chongqing', 'Asia/Chungking', 'Asia/Harbin', 'PRC']);

/** 时区下拉「常用」组（照 Multica 的常用城市，中文城市名在 tzCity） */
export const COMMON_TIMEZONES = [
  'Asia/Shanghai', 'UTC', 'Asia/Tokyo', 'America/New_York', 'Europe/London', 'America/Los_Angeles', 'Asia/Singapore',
  'Asia/Seoul',
];

/** 新建自动化的默认时区：「设置 → 个人资料」里选的，没选用系统时区 */
export function localTimezone(): string {
  if (preferredTimezone()) return preferredTimezone();
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || DEFAULT_TIMEZONE;
    return SHANGHAI_ALIASES.has(tz) ? DEFAULT_TIMEZONE : tz;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

/** 页面里的分组标题（属性、触发器、触发方式、时间表……）：比字段名大一号、加粗，拉开层级 */
export const GROUP_TITLE = 'text-13 font-semibold tracking-wide text-[var(--text-primary)]';
/** 分组里的字段名 */
export const FIELD_LABEL = 'text-12 text-[var(--text-secondary)]';
/** 详情页各分区的卡片（和触发器卡片同款） */
export const CARD = 'rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]';

/** 运行状态点的颜色：完成绿、失败红、跳过灰，进行中用正文色 */
export const RUN_DOT: Record<string, string> = {
  completed: 'bg-[var(--diff-add-fg)]',
  failed: 'bg-[var(--error-fg)]',
  skipped: 'bg-[var(--text-tertiary)]',
};

/**
 * 从最近一条往前数连着失败了几次（重试过的每次尝试都算）：页头「连续 N 次运行失败」。
 * 碰到没失败的运行、或一次没失败的尝试就停。
 */
export function failureStreak(history: AutopilotRun[]): number {
  let n = 0;
  for (const r of history) {
    if (r.status !== 'failed') break;
    const attempts = r.attempts?.length ? r.attempts : [{ status: 'failed' }];
    let k = 0;
    while (k < attempts.length && attempts[attempts.length - 1 - k].status === 'failed') k += 1;
    n += Math.max(k, 1);
    if (k < attempts.length) break;
  }
  return n;
}

/** 控制面自己写的几种失败原因（被停止、任务被改成阻塞 / 取消）→ 文案 key */
const KNOWN_REASONS: Record<string, string> = {
  cancelled: 'cancelled', 'issue blocked': 'issueBlocked', 'issue cancelled': 'issueCancelled', 'task failed': 'taskFailed',
};

/**
 * 失败原因的人话：任务运行失败的用任务页那套文案（「工作环境准备失败：多半是克隆仓库失败…」），
 * 控制面自己写的几种翻成中文，其余照原因原文。
 */
export function failureText(
  t: TFunction, tRuns: TFunction, code: string | null | undefined, reason: string | null | undefined,
): string {
  if (!code) return reason && KNOWN_REASONS[reason] ? t(`runReason.${KNOWN_REASONS[reason]}`) : reason ?? '';
  const label = tRuns(`failure.${code}`, { defaultValue: code });
  const hint = tRuns(`failureHint.${code}`, { defaultValue: '' });
  return hint ? `${label}：${hint}` : label;
}

/** 「已跳过」原因的人话：按服务端给的 reason_code 翻，认不出的写通用一句（原文是英文，不直接给用户看）。 */
export function skipText(t: TFunction, run: Pick<AutopilotRun, 'reason_code'>): string {
  return t(`skipReason.${run.reason_code ?? 'generic'}`, { defaultValue: t('skipReason.generic') });
}

export function autopilotErrorText(t: TFunction, error: unknown): string {
  const e = decodeTeamError(error);
  return t(`errors.${e.code}`, { defaultValue: e.message || t('errors.generic') });
}

export function formatDateTime(value: string | null | undefined, lang: string): string {
  return value ? new Date(value).toLocaleString(lang, { dateStyle: 'medium', timeStyle: 'short' }) : '';
}

/** 列表、运行历史用的短格式「10月26日 05:49」，不在今年才带年份 */
export function formatShortDateTime(value: string | null | undefined, lang: string): string {
  if (!value) return '';
  const d = new Date(value);
  return d.toLocaleString(lang, {
    ...(d.getFullYear() !== new Date().getFullYear() && { year: 'numeric' }),
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
}

// ---------------------------------------------------------------------------
// webhook 地址：控制面只存 token 的哈希，明文只在创建 / 重新生成时拿到一次
// ---------------------------------------------------------------------------

const knownTokens = new Map<string, string>();

/** 把响应里带回的一次性 token 记下来（本次打开期间可再显示、复制）。 */
export function rememberTokens(triggers: AutopilotTrigger[] | undefined): void {
  for (const tr of triggers ?? []) if (tr.webhook_token) knownTokens.set(tr.id, tr.webhook_token);
}

export function knownToken(triggerId: string): string | undefined {
  return knownTokens.get(triggerId);
}

export const WEBHOOK_PATH = '/team/hooks/autopilots/';

/** 当前登录的控制面地址（webhook 完整 URL = 它 + `/team/hooks/autopilots/<token>`）。 */
export function useControlPlaneUrl(): string {
  const [url, setUrl] = useState('');
  useEffect(() => {
    let alive = true;
    void window.electronAPI?.awb?.get?.()
      .then((snap) => {
        if (alive) setUrl(String(snap?.controlPlaneUrl ?? '').replace(/\/+$/, ''));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  return url;
}

// ---------------------------------------------------------------------------
// 时间表（照 Multica schedule-editor/model + cron-mapping + describe，多一档「每年」）：
// 时间 = 定时（HH:MM）或间隔（每 N 小时的第 M 分 / 每 N 分钟）；重复 = 每天 / 工作日 / 每周几天 / 每月 / 每年。
// 超出这套模型的 cron 记为 custom，原样保留、只显示 cron。
// ---------------------------------------------------------------------------

export type RepeatKind = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'yearly' | 'custom';

export interface ScheduleParts {
  repeat: RepeatKind;
  timeKind: 'at' | 'every';
  time: string; // HH:MM
  interval: number; // 小时 1-23 / 分钟 1-59
  unit: 'hours' | 'minutes';
  minute: number; // 每 N 小时的第几分
  winFrom: number; // 间隔的时间窗口：起止小时 0-23，0~23 = 全天（小时档窗口两端都落在 minute 分，分钟档按整点）
  winTo: number;
  weekdays: number[]; // 0=周日，升序去重
  monthDay: number;
  month: number; // 1-12
}

export const DEFAULT_PARTS: ScheduleParts = {
  repeat: 'daily', timeKind: 'at', time: '09:00', interval: 1, unit: 'hours', minute: 0, winFrom: 0, winTo: 23, weekdays: [1], monthDay: 1, month: 1,
};

const pad = (n: number) => String(n).padStart(2, '0');

/** 星期集合 → cron 第 5 段：连着的两天以上写成区间（1-5），其余逗号分隔。 */
function dowField(days: number[]): string {
  const sorted = [...new Set(days)].sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j += 1;
    out.push(j > i ? `${sorted[i]}-${sorted[j]}` : String(sorted[i]));
    i = j + 1;
  }
  return out.join(',') || '1';
}

function parseDow(field: string): number[] | null {
  const days = new Set<number>();
  for (const part of field.split(',')) {
    const m = /^(\d)(?:-(\d))?$/.exec(part);
    if (!m) return null;
    const lo = Number(m[1]);
    const hi = m[2] === undefined ? lo : Number(m[2]);
    if (lo > hi || hi > 7) return null;
    for (let d = lo; d <= hi; d += 1) days.add(d % 7);
  }
  return [...days].sort((a, b) => a - b);
}

/**
 * 数字框按 ↑ ↓ 的下一个值（照 Multica NumberField）：到边界再按绕回另一头；框里是范围外的数，
 * 按键先落到它越过的那个边界（不是从边界再走一步）；框里不是数就从已提交的值走。
 */
export function stepNumber(typed: number, committed: number, min: number, max: number, dir: 1 | -1): number {
  const inRange = Number.isNaN(typed) || (typed >= min && typed <= max);
  if (!inRange) return Math.min(max, Math.max(min, typed));
  const next = (Number.isNaN(typed) ? committed : typed) + dir;
  return next > max ? min : next < min ? max : next;
}

export function toCron(p: ScheduleParts): string {
  if (p.repeat === 'custom') return '';
  const [h, m] = p.time.split(':').map((x) => Number.parseInt(x, 10) || 0);
  const every = (n: number) => (n === 1 ? '*' : `*/${n}`);
  const windowed = p.winFrom !== 0 || p.winTo !== 23;
  const span = p.winFrom === p.winTo ? String(p.winFrom) : `${p.winFrom}-${p.winTo}`;
  const hours = !windowed ? every(p.interval) : `${p.winFrom}-${p.winTo}${p.interval === 1 ? '' : `/${p.interval}`}`;
  const clock = p.timeKind === 'at' ? `${m} ${h}`
    : p.unit === 'minutes' ? `${every(p.interval)} ${windowed ? span : '*'}` : `${p.minute} ${hours}`;
  const days = {
    daily: '* * *',
    weekdays: '* * 1-5',
    weekly: `* * ${dowField(p.weekdays)}`,
    monthly: `${p.monthDay} * *`,
    yearly: `${p.monthDay} ${p.month} *`,
  }[p.repeat];
  return `${clock} ${days}`;
}

/** 能归进这套模型的 cron 拆开；别的 repeat = custom。 */
export function fromCron(cron: string): ScheduleParts {
  const custom: ScheduleParts = { ...DEFAULT_PARTS, repeat: 'custom' };
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return custom;
  const [mi, ho, dom, mon, dow] = f;
  const int = (x: string, lo: number, hi: number) => (/^\d+$/.test(x) && +x >= lo && +x <= hi ? +x : null);
  const step = (x: string, hi: number) => (x === '*' ? 1 : /^\*\/\d+$/.test(x) ? int(x.slice(2), 1, hi) : null);
  const out: ScheduleParts = { ...DEFAULT_PARTS };
  const minute = int(mi, 0, 59);
  const hour = int(ho, 0, 23);
  // 小时段：`*`、`*/N`（全天）、`H1-H2`、`H1-H2/N`（窗口）
  const win = /^(\d+)-(\d+)(?:\/(\d+))?$/.exec(ho);
  const lo = win ? int(win[1], 0, 23) : null;
  const hi = win ? int(win[2], 0, 23) : null;
  const winStep = win?.[3] === undefined ? 1 : int(win[3], 1, 23);
  const windowed = lo !== null && hi !== null && lo <= hi && winStep !== null;
  if (minute !== null && hour !== null) {
    out.time = `${pad(hour)}:${pad(minute)}`;
    out.minute = minute;
  } else if (minute !== null && step(ho, 23) !== null) {
    Object.assign(out, { timeKind: 'every', unit: 'hours', interval: step(ho, 23), minute });
  } else if (minute !== null && windowed) {
    Object.assign(out, { timeKind: 'every', unit: 'hours', interval: winStep, minute, winFrom: lo, winTo: hi });
  } else if (step(mi, 59) !== null && ho === '*') {
    Object.assign(out, { timeKind: 'every', unit: 'minutes', interval: step(mi, 59) });
  } else if (step(mi, 59) !== null && (hour !== null || (windowed && winStep === 1))) {
    // 分钟档的窗口只到整点（一个小时也算窗口）
    Object.assign(out, { timeKind: 'every', unit: 'minutes', interval: step(mi, 59), winFrom: lo ?? hour, winTo: hi ?? hour });
  } else {
    return custom;
  }
  const day = int(dom, 1, 31);
  if (dom === '*' && mon === '*' && dow === '*') out.repeat = 'daily';
  else if (dom === '*' && mon === '*' && dow === '1-5') out.repeat = 'weekdays';
  else if (dom === '*' && mon === '*' && parseDow(dow)) Object.assign(out, { repeat: 'weekly', weekdays: parseDow(dow) });
  else if (day !== null && mon === '*' && dow === '*') Object.assign(out, { repeat: 'monthly', monthDay: day });
  else if (day !== null && int(mon, 1, 12) !== null && dow === '*') {
    Object.assign(out, { repeat: 'yearly', monthDay: day, month: int(mon, 1, 12) });
  } else return custom;
  return out;
}

/** 一周几天的说法：连着三天以上说「周一至周五」，其余「周一、周三」（Multica formatDayList）。 */
function dayList(t: TFunction, days: number[]): string {
  const name = (d: number) => t(`schedule.days.${d}`);
  const parts: string[] = [];
  const sorted = [...new Set(days)].sort((a, b) => a - b);
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j += 1;
    if (sorted[j] - sorted[i] >= 2) parts.push(t('schedule.describe.range', { from: name(sorted[i]), to: name(sorted[j]) }));
    else for (let d = i; d <= j; d += 1) parts.push(name(sorted[d]));
    i = j + 1;
  }
  return parts.join(t('schedule.describe.join'));
}

/** 时间表的人话（「每年 1 月 1 日 09:00」「每周一 09:00」「每 2 小时（第 0 分）」）；超出模型的 cron 返回 null。 */
export function describeSchedule(t: TFunction, cron: string | null): string | null {
  if (!cron) return null;
  const p = fromCron(cron);
  if (p.repeat === 'custom') return null;
  const days = {
    daily: t('schedule.describe.daily'),
    weekdays: t('schedule.describe.weekdays'),
    weekly: t('schedule.describe.weekly', { days: dayList(t, p.weekdays) }),
    monthly: t('schedule.describe.monthly', { day: p.monthDay }),
    yearly: t('schedule.describe.yearly', { month: p.month, day: p.monthDay }),
  }[p.repeat];
  if (p.timeKind === 'at') return t('schedule.describe.at', { days, time: p.time });
  const windowed = p.winFrom !== 0 || p.winTo !== 23;
  // 带窗口时起止时刻已经写了第几分，不再另写
  const window = windowed ? t('schedule.describe.window', {
    from: `${pad(p.winFrom)}:${pad(p.unit === 'hours' ? p.minute : 0)}`, to: `${pad(p.winTo)}:${pad(p.unit === 'hours' ? p.minute : 59)}`,
  }) : '';
  let every = p.unit === 'minutes'
    ? t(p.interval === 1 ? 'schedule.describe.everyMinute' : 'schedule.describe.everyMinutes', { n: p.interval })
    : windowed ? t(p.interval === 1 ? 'schedule.describe.everyHourWindow' : 'schedule.describe.everyHoursWindow', { n: p.interval })
      : t(p.interval === 1 ? 'schedule.describe.everyHour' : 'schedule.describe.everyHours', { n: p.interval, minute: pad(p.minute) });
  if (window) every = t('schedule.describe.everyIn', { every, window });
  return p.repeat === 'daily' ? every : t('schedule.describe.every', { days, every });
}

/** 时区的城市名（「上海」）：常见几个有译名，其余取 IANA 最后一段（照 Multica cityLabel）。 */
export function timezoneCity(t: TFunction, tz: string): string {
  if (!tz || tz === 'UTC') return tz || 'UTC';
  return t(`tzCity.${tz.replace(/\//g, '_')}`, { defaultValue: tz.split('/').pop()?.replace(/_/g, ' ') ?? tz });
}

/** 「GMT+8」这样的偏移 */
export function timezoneOffset(tz: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'shortOffset' })
      .formatToParts(new Date()).find((x) => x.type === 'timeZoneName')?.value ?? '';
  } catch {
    return '';
  }
}

/** 触发器 / 列表里的一句话：人话 + 时区城市；超出模型时退回 cron 本身。 */
export function scheduleSummary(t: TFunction, cron: string | null, tz: string | null): string {
  const human = describeSchedule(t, cron);
  if (!human) return cron ?? '';
  return tz ? `${human} · ${timezoneCity(t, tz)}` : human;
}

/** 距现在多久（「3 小时 20 分后」「12 天 4 小时后」，零头为 0 不写：「1 天后」「2 小时后」；超过 30 天「约 2 个月后」「约 4 年后」），照 Multica countdown。 */
export function countdown(t: TFunction, iso: string, now = Date.now()): string {
  const mins = Math.floor((new Date(iso).getTime() - now) / 60_000);
  if (mins < 1) return t('schedule.countdown.lessThanMinute');
  const days = Math.floor(mins / 1440);
  if (days > 30) {
    const months = Math.round(days / 30.44);
    return months < 12
      ? t('schedule.countdown.months', { count: months })
      : t('schedule.countdown.years', { count: Math.round(days / 365.25) });
  }
  const hours = Math.floor((mins % 1440) / 60);
  if (days > 0) return hours ? t('schedule.countdown.days', { days, hours }) : t('schedule.countdown.daysOnly', { days });
  if (hours > 0) {
    return mins % 60 ? t('schedule.countdown.hours', { hours, minutes: mins % 60 }) : t('schedule.countdown.hoursOnly', { hours });
  }
  return t('schedule.countdown.minutes', { minutes: mins });
}
