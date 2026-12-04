/**
 * 数字员工的活动统计（照 Multica use-agent-activity + agents-page）：近 30 天按天的运行（服务端 usage/employee-activity）、
 * 近 30 天运行数（usage/employee-run-counts），以及列表的排序、筛选、拼音搜索和显示配置（按团队空间存 localStorage）。
 */
import { pinyin } from 'pinyin-pro';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { teamQueryClient } from '../query/client';
import { EMPLOYEE_ACTIVITY_DAYS as DAYS, employeeActivityOptions, employeeRunCountsOptions } from '../query/pageQueries';
import { dayKeys } from '../usage/model';
import type { Access, Engine, TeamEmployee } from './types';

export interface ActivityRow {
  employee_id: string;
  date: string;
  run_count: number;
  failed_count: number;
  cancelled_count: number;
  total_seconds: number;
  duration_count: number;
}

/** 一天的运行：成功 + 失败 + 已停止 = total */
export interface DayBucket {
  total: number;
  failed: number;
  completed: number;
  cancelled: number;
}

export interface EmployeeActivity {
  /** 30 个自然日，旧 → 新，没跑的日子补 0 */
  buckets: DayBucket[];
  totalSeconds: number;
  durationCount: number;
}

/** 把服务端的（员工, 天）格子摊成每名员工 30 天的序列 */
export function buildActivity(rows: ActivityRow[], today = new Date()): Map<string, EmployeeActivity> {
  const index = new Map(dayKeys(DAYS, today).map((k, i) => [k, i]));
  const out = new Map<string, EmployeeActivity>();
  for (const r of rows) {
    const slot = index.get(r.date);
    if (slot === undefined) continue;
    let a = out.get(r.employee_id);
    if (!a) {
      a = { buckets: Array.from({ length: DAYS }, () => ({ total: 0, failed: 0, completed: 0, cancelled: 0 })), totalSeconds: 0, durationCount: 0 };
      out.set(r.employee_id, a);
    }
    const b = a.buckets[slot];
    b.total += r.run_count;
    b.failed += r.failed_count;
    b.cancelled += r.cancelled_count;
    b.completed += r.run_count - r.failed_count - r.cancelled_count;
    a.totalSeconds += r.total_seconds;
    a.durationCount += r.duration_count;
  }
  return out;
}

/** 最近一次有运行的日子是几天前（0 = 今天）；30 天内没有就是 null */
export function lastActiveDays(activity: EmployeeActivity | undefined): number | null {
  if (!activity) return null;
  for (let i = activity.buckets.length - 1; i >= 0; i--) {
    if (activity.buckets[i].total > 0) return activity.buckets.length - 1 - i;
  }
  return null;
}

/** 最近 days 天（含今天）的运行数和成功率（照 Multica summarizeActivityWindow） */
export function windowSummary(activity: EmployeeActivity | undefined, days: number): { runs: number; rate: number | null } {
  let runs = 0;
  let completed = 0;
  let failed = 0;
  for (const b of activity?.buckets.slice(-days) ?? []) {
    runs += b.total;
    completed += b.completed;
    failed += b.failed;
  }
  return { runs, rate: successRate(completed, failed) };
}

/** 成功率 = 成功 / (成功 + 失败)，已停止的不算；没有成功也没有失败时是 null（照 Multica，不能写 100%） */
export function successRate(completed: number, failed: number): number | null {
  const outcomes = completed + failed;
  return outcomes > 0 ? Math.round((completed / outcomes) * 100) : null;
}

/** 名称 / 描述 / 所有者里搜：原文包含，或拼音（全拼、首字母、混拼）前缀匹配（照 Multica matchesPinyin） */
export function matchesPinyin(name: string, query: string): boolean {
  if (!query) return true;
  if (!/[\u4e00-\u9fff]/.test(name)) return false;
  const q = query.toLowerCase();
  const full = pinyin(name, { toneType: 'none', type: 'array', v: true });
  if (full.join('').startsWith(q)) return true;
  if (full.map((p) => p[0] || '').join('').startsWith(q)) return true;
  const match = (ai: number, qi: number): boolean => {
    if (qi >= q.length) return true;
    if (ai >= full.length) return false;
    const syllable = full[ai];
    for (let len = syllable.length; len >= 1; len--) {
      if (q.substring(qi, qi + len) === syllable.substring(0, len) && match(ai + 1, qi + len)) return true;
    }
    return false;
  };
  return match(0, 0);
}

export function matchesSearch(e: Pick<TeamEmployee, 'name' | 'description' | 'owner_name'>, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [e.name, e.description, e.owner_name].some((s) => !!s && (s.toLowerCase().includes(q) || matchesPinyin(s, q)));
}

// ---- 显示配置 ----

export type SortField = 'lastActive' | 'name' | 'runs' | 'created';
export type SortDirection = 'asc' | 'desc';
export const SORT_FIELDS: SortField[] = ['lastActive', 'name', 'runs', 'created'];
/** 换到某个字段时的默认方向（照 Multica AGENT_SORT_DEFAULT_DIRECTION） */
export const SORT_DEFAULT: Record<SortField, SortDirection> = { lastActive: 'desc', name: 'asc', runs: 'desc', created: 'desc' };

/** 可以隐藏的列；名称、勾选框、「⋯」一直在 */
export type ColumnKey = 'workload' | 'owner' | 'engine' | 'access' | 'lastActive' | 'runs' | 'activity' | 'created';
export const COLUMN_KEYS: ColumnKey[] = ['workload', 'owner', 'engine', 'access', 'lastActive', 'runs', 'activity', 'created'];

export interface ListFilters {
  engine: Engine | '';
  access: Access | '';
  owners: string[];
  models: string[];
}
export const EMPTY_FILTERS: ListFilters = { engine: '', access: '', owners: [], models: [] };

export interface ListView {
  sortField: SortField;
  sortDirection: SortDirection;
  /** 照 Multica：创建时间默认不显示 */
  hidden: ColumnKey[];
}
export const DEFAULT_VIEW: ListView = { sortField: 'lastActive', sortDirection: 'desc', hidden: ['created'] };

const viewKey = (spaceId: string) => `team.employees.view.${spaceId}`;

export function loadView(spaceId: string): ListView {
  try {
    const raw = JSON.parse(localStorage.getItem(viewKey(spaceId)) ?? 'null') as Partial<ListView> | null;
    if (!raw) return DEFAULT_VIEW;
    return {
      sortField: SORT_FIELDS.includes(raw.sortField as SortField) ? (raw.sortField as SortField) : DEFAULT_VIEW.sortField,
      sortDirection: raw.sortDirection === 'asc' ? 'asc' : 'desc',
      hidden: Array.isArray(raw.hidden) ? raw.hidden.filter((k) => COLUMN_KEYS.includes(k)) : DEFAULT_VIEW.hidden,
    };
  } catch {
    return DEFAULT_VIEW;
  }
}

export function saveView(spaceId: string, view: ListView): void {
  try {
    localStorage.setItem(viewKey(spaceId), JSON.stringify(view));
  } catch {
    // 存不了就只在本次有效
  }
}

export interface ListRow {
  employee: TeamEmployee;
  activity: EmployeeActivity | undefined;
  runCount: number;
  lastActive: number | null;
}

/** 照 Multica agents-page：名称按字母；运行数、创建时间按数值；最近活跃降序是最近的在前、30 天没动静的最后（升序整个反过来），同天按运行数 */
export function sortRows(rows: ListRow[], field: SortField, direction: SortDirection): ListRow[] {
  const dir = direction === 'asc' ? 1 : -1;
  const byName = (a: ListRow, b: ListRow) => a.employee.name.localeCompare(b.employee.name);
  return [...rows].sort((a, b) => {
    if (field === 'name') return byName(a, b) * dir;
    if (field === 'runs') return (a.runCount - b.runCount) * dir || byName(a, b);
    if (field === 'created') return (Date.parse(a.employee.created_at) - Date.parse(b.employee.created_at)) * dir;
    const av = a.lastActive ?? Number.POSITIVE_INFINITY;
    const bv = b.lastActive ?? Number.POSITIVE_INFINITY;
    const byDays = direction === 'desc' ? av - bv : bv - av;
    return (Number.isNaN(byDays) ? 0 : byDays) || b.runCount - a.runCount || byName(a, b);
  });
}

const NO_ACTIVITY_ROWS: ActivityRow[] = [];
const NO_COUNT_ROWS: { employee_id: string; run_count: number }[] = [];

/** 团队空间里各员工的活动和运行数；运行入队 / 结束时由缓存规则失效重取 */
export function useEmployeeStats(spaceId: string) {
  const activityRows = useQuery(employeeActivityOptions(spaceId), teamQueryClient).data ?? NO_ACTIVITY_ROWS;
  const countRows = useQuery(employeeRunCountsOptions(spaceId), teamQueryClient).data ?? NO_COUNT_ROWS;
  // 「今天」按日期串刷新：过了零点下一次渲染就按新的一天摊 30 天
  const day = new Date().toDateString();
  const activity = useMemo(() => buildActivity(activityRows, new Date(day)), [activityRows, day]);
  const runCounts = useMemo(() => new Map(countRows.map((r) => [r.employee_id, r.run_count])), [countRows]);
  return { activity, runCounts };
}
