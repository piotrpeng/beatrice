/**
 * 用量统计（第 21 项）的接口形状、格式化与聚合。接口见 server/control-plane/awb_cp/team/usage.py：
 * 只统计已结束的运行，按结束时间落到查看者时区（请求带 `tz`）的自然日；费用是服务端按模型价目表估算的。
 */
import type { TFunction } from 'i18next';

import { formatCompactTokens, formatUsd } from '@/lib/usageFormat';

import type { TeamRun } from '../issues/types';
import { teamTimezone } from '../timezone';

export const RESTRICTED = '__restricted__';
export const TIME_RANGES = [1, 7, 30, 90, 180] as const;
export type TimeRange = (typeof TIME_RANGES)[number];

export interface UsageTotals {
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  total_seconds: number;
  /** 真跑过（开始、结束都有）的运行数，平均耗时 = total_seconds / duration_count */
  duration_count: number;
  /** 已结束的运行数 */
  run_count: number;
  failed_count: number;
  cancelled_count: number;
  /** 涉及的任务数 */
  issue_count: number;
}

export type DailyUsage = UsageTotals & { date: string };
export type SquadUsage = UsageTotals & { squad_id: string; members: (UsageTotals & { employee_id: string })[] };
export type EmployeeUsage = UsageTotals & { employee_id: string; name: string; archived: boolean };

export interface FailureDaily {
  date: string;
  status: 'completed' | 'failed' | 'cancelled';
  failure_reason: string;
  run_count: number;
}

export interface FailureByEmployee {
  employee_id: string;
  name: string;
  status: 'completed' | 'failed' | 'cancelled';
  failure_reason: string;
  run_count: number;
}

export interface RunUsage {
  id: string;
  employee_id: string;
  employee_name: string;
  status: string;
  trigger_source: string;
  failure_reason: string | null;
  engine: string;
  model: string;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  duration_seconds: number;
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
}

/** 用量页「错误」下钻：失败的运行（运行视图 + 任务编号 / 标题 / 对话名 + 归类后的原因，口径同 failures 两张表） */
export type FailedRun = TeamRun & {
  chat_id?: string | null;
  reason: string;
  issue_identifier: string | null;
  issue_title: string | null;
  /** 运行挂在任务上，但任务已经删了 */
  issue_deleted?: boolean;
  /** 自己的私聊运行：对话名 */
  chat_title?: string | null;
};

/** 没列出的失败运行的缘由：私有数字员工、别人的私聊、已删除的对话、超出列表上限 */
export type HiddenCause = 'restricted_employee' | 'private_chat' | 'deleted_chat' | 'limit';
export const HIDDEN_CAUSES: HiddenCause[] = ['restricted_employee', 'private_chat', 'deleted_chat', 'limit'];

/** 用量总览 `GET …/usage/overview` 的 `failed_runs`：列出的 + 没列出的（按员工 × 原因 × 缘由计数），两者加起来等于失败数 */
export interface FailedRunsPage {
  runs: FailedRun[];
  hidden: { employee_id: string; reason: string; cause: HiddenCause; run_count: number }[];
}

export interface IssueUsage {
  issue_id: string;
  totals: UsageTotals & { all_run_count: number };
  runs: RunUsage[];
  /** 有 tokens 但价目表里没有的模型：费用按 0 计（照 Multica） */
  unpriced_models: string[];
}

export interface EmployeeUsageDetail {
  employee_id: string;
  days: number;
  totals: UsageTotals;
  daily: DailyUsage[];
}

/** 按哪个时区分天（照 Multica useViewingTimezone）：个人资料里选的，没选用系统时区 */
export const viewerTz = teamTimezone;

export const totalTokens = (u: Pick<UsageTotals, 'input_tokens' | 'output_tokens' | 'cache_read_tokens' | 'cache_creation_tokens'>) =>
  u.input_tokens + u.output_tokens + u.cache_read_tokens + u.cache_creation_tokens;

export const fmtCost = (n: number) => formatUsd(n);
export const fmtTokens = (n: number) => formatCompactTokens(n);

/** 「1 小时 5 分钟」「12 分钟」「<1 分钟」；0 写「—」（同 Solo 用量历史的零值）。 */
export function fmtDuration(t: TFunction, seconds: number): string {
  if (!(seconds > 0)) return '—';
  if (seconds < 60) return t('duration.lessThanMinute');
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h ? t('duration.hoursMinutes', { h, m }) : t('duration.minutes', { m });
}

export function sumTotals(rows: UsageTotals[]): UsageTotals {
  const out: UsageTotals = {
    cost_usd: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0,
    total_seconds: 0, duration_count: 0, run_count: 0, failed_count: 0, cancelled_count: 0, issue_count: 0,
  };
  for (const r of rows) {
    for (const k of Object.keys(out) as (keyof UsageTotals)[]) out[k] += r[k];
  }
  return out;
}

/** 今天往前 days 天的日期键（按 viewerTz 分天，升序），补齐没数据的日子。 */
export function dayKeys(days: number, today = new Date()): string[] {
  const [y, m, d] = today.toLocaleDateString('en-CA', { timeZone: viewerTz() }).split('-').map(Number);
  const keys: string[] = [];
  for (let i = days - 1; i >= 0; i--) keys.push(new Date(Date.UTC(y, m - 1, d - i)).toISOString().slice(0, 10));
  return keys;
}

export interface Bucket {
  key: string;
  label: string;
  value: number;
  /** 堆叠柱的各段（和 BarChart 的 series 一一对应），加起来等于 value */
  parts?: number[];
}

/** 按天的值填满窗口；weekly 时每 7 天一桶（从窗口起点算），标签是该桶第一天。给了 partsOf 就按段分别累加。 */
export function bucketize(
  keys: string[],
  valueOf: (date: string) => number,
  grain: 'daily' | 'weekly',
  partsOf?: (date: string) => number[],
): Bucket[] {
  const chunks = grain === 'daily' ? keys.map((k) => [k]) : Array.from({ length: Math.ceil(keys.length / 7) }, (_, i) => keys.slice(i * 7, i * 7 + 7));
  return chunks.map((chunk) => ({
    key: chunk[0],
    label: chunk[0].slice(5),
    value: chunk.reduce((s, k) => s + valueOf(k), 0),
    ...(partsOf && {
      parts: chunk.map(partsOf).reduce((sum, p) => sum.map((v, i) => v + (p[i] ?? 0))),
    }),
  }));
}

/** 失败原因的显示名：已知的翻译，其余原样。 */
export function reasonLabel(t: TFunction, reason: string): string {
  return t(`reasons.${reason.replace(/\./g, '_')}`, { defaultValue: reason });
}

/** 按失败率排时样本至少这么多次才参与排名，少的沉到后面但不藏（Multica MIN_RATE_SAMPLE） */
export const MIN_RATE_SAMPLE = 10;

/** 错误页「按数字员工」排序（Multica sortAgentFailures）：失败数，同数比失败率；失败率先把样本不足的放后面 */
export function sortFailures<T extends { failed: number; total: number }>(rows: [string, T][], by: 'failed' | 'rate'): [string, T][] {
  const rate = (r: T) => (r.total > 0 ? r.failed / r.total : 0);
  if (by === 'failed') return [...rows].sort(([, a], [, b]) => b.failed - a.failed || rate(b) - rate(a));
  const sample = (r: T) => (r.total >= MIN_RATE_SAMPLE ? 0 : 1);
  return [...rows].sort(([, a], [, b]) => sample(a) - sample(b) || rate(b) - rate(a) || b.failed - a.failed);
}

/** 纵轴：最高一档 top（柱高按它算）和各档刻度（不含 0）。 */
export interface Scale {
  top: number;
  ticks: number[];
}

/**
 * 纵轴刻度 2～3 档，步长取 1 / 2 / 2.5 / 5 × 10^n（计数类只取 1 / 2 / 5 × 10^n 且至少 1），最高一档不低于最大值，
 * 柱子不会顶出最上面的刻度。
 */
export function niceScale(max: number, integer = false): Scale {
  if (!(max > 0)) return { top: 0, ticks: [] };
  const raw = max / 3;
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const steps = (integer ? [1, 2, 5, 10] : [1, 2, 2.5, 5, 10]).map((m) => m * pow);
  let step = steps.find((v) => v >= raw) ?? 10 * pow;
  if (integer) step = Math.max(1, Math.round(step));
  const n = Math.max(2, Math.ceil(max / step - 1e-9));
  const ticks = Array.from({ length: n }, (_, i) => Number(((i + 1) * step).toPrecision(12)));
  return { top: ticks[n - 1], ticks };
}

export type DurationUnit = 'seconds' | 'minutes' | 'hours';

/** 运行时长的纵轴：按最大值选秒 / 分钟 / 小时为单位取整档，刻度不会出现「<1 分钟」这种写法。 */
export function durationScale(maxSeconds: number): Scale & { unit: DurationUnit; per: number } {
  const [unit, per]: [DurationUnit, number] =
    maxSeconds < 120 ? ['seconds', 1] : maxSeconds < 2 * 3600 ? ['minutes', 60] : ['hours', 3600];
  const s = niceScale(maxSeconds / per, unit === 'seconds');
  return { unit, per, top: s.top * per, ticks: s.ticks.map((v) => v * per) };
}
