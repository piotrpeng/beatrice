/**
 * 目标（第 32 项，ADR-0032、ADR-0036）：接口形状、状态外观、纯函数（分组、按钮可见性、五段门禁、账本树、任务树）、列表钩子。
 * 接口见 server/control-plane/awb_cp/team/goals.py。
 */
import { useQuery } from '@tanstack/react-query';
import { useCallback } from 'react';

import { qs } from '../api';
import type { ActorType, StatusCategory } from '../issues/types';
import { teamQueryClient } from '../query/client';
import { goalListOptions } from '../query/pageQueries';
import type { PlatformDetails } from '../platformText';

export const GOAL_STATUSES = ['running', 'achieved', 'cancelled'] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];

/**
 * 目标状态借任务状态圈和同语义的颜色（全界面一个状态一个颜色）：推进中 = 进行中橙半圈，已达成 = 已完成蓝勾，
 * 已取消 = 灰叉。
 */
export const GOAL_STATUS_LOOK: Record<GoalStatus, { category: StatusCategory; key: string; color: string }> = {
  running: { category: 'started', key: 'in_progress', color: '#f59e0b' },
  achieved: { category: 'done', key: 'done', color: '#3b82f6' },
  cancelled: { category: 'closed', key: 'cancelled', color: '#6b7280' },
};

export type PauseReason =
  | 'budget'
  | 'deadline'
  | 'question'
  | 'escalated'
  | 'stop_condition'
  | 'evaluation_capped'
  | 'done_when_missing'
  | 'installed'
  | 'manual'
  | 'owner_unavailable'
  | 'runs_failed';

/** 暂停时服务端附的现场；字段按 pause_reason 分，其余为空 */
export interface PauseDetail {
  used?: number;
  budget?: number;
  due_date?: string;
  run_id?: string;
  question?: string;
  employee_id?: string;
  /** stop_condition：哪一条、碰到了什么 */
  condition?: string;
  detail?: string;
  /** escalated：决策包；evaluation_capped：最近一次评估的结论 */
  summary?: string;
  tried?: string;
  options?: string[];
  recommendation?: string;
  partial?: string;
  /** runs_failed：连续没跑成的轮数、最后一次的失败原因和报错末尾 */
  count?: number;
  failure_reason?: string;
  error?: string;
}


export type Verdict = 'met' | 'not_met' | 'stop';

/** 一次独立评估的结论（goals.last_evaluation / 迭代上的 verdict）。 */
export interface GoalVerdict {
  verdict: Verdict;
  items: { condition: string; met: boolean; evidence: string }[];
  summary: string;
}

export interface GoalEvaluation extends GoalVerdict {
  iteration: number;
  run_id: string | null;
  at: string;
}

export type MergeRequestState = 'verifying' | 'merging' | 'merged' | 'rejected' | 'failed' | 'open';

export interface GoalMergeRequest {
  id: string;
  goal_id: string;
  issue_id: string;
  issue_identifier: string;
  issue_title: string;
  project_id: string;
  project_name: string;
  employee_id: string;
  employee_name: string;
  source_branch: string;
  target_branch: string;
  title: string;
  description: string;
  mr_iid: number | null;
  mr_url: string;
  state: MergeRequestState;
  error: string;
  /** 审查没过时的理由 */
  reason: string;
  review_run_id: string | null;
  decided_at: string | null;
  created_at: string;
  updated_at: string;
}

export type MergeProtectionState = 'protected' | 'unprotected' | 'unknown' | 'no_connection' | 'not_git';

export interface MergeProtection {
  project_id: string;
  project_name: string;
  state: MergeProtectionState;
  detail: string;
}

export interface TeamGoal {
  id: string;
  space_id: string;
  title: string;
  description: string;
  scope: string;
  constraints: string;
  done_when: string;
  stop_if: string;
  status: GoalStatus;
  owner_type: 'employee' | 'squad';
  owner_id: string;
  owner_name: string;
  proposer_id: string;
  proposer_name: string;
  due_date: string | null;
  /** 换路阶梯每级几轮：连续这么多轮无进展就升一级 */
  ladder_level: number;
  no_progress: number;
  /** 连续几次评估没通过（到 3 暂停） */
  evaluation_streak: number;
  next_iteration_at: string | null;
  pending_reasons: string[];
  iteration_count: number;
  token_budget: number | null;
  paused: boolean;
  paused_at: string | null;
  pause_reason: PauseReason | null;
  pause_detail: PauseDetail | null;
  achieved_at: string | null;
  /** 最近一次评估满足了几条 / 共几条；没评估过 null */
  evaluated: { met: number; total: number } | null;
  /** 眼下的处境（goals._situation）：上一轮没进展卡住了 / 负责人交代了在等；其余为空。界面上并进「已暂停」（isHalted） */
  situation: GoalSituation | null;
  issue_count: number;
  created_at: string;
  updated_at: string;
}

export interface GoalIssue {
  id: string;
  identifier: string;
  title: string;
  status: string;
  status_name?: string;
  status_category?: StatusCategory | null;
  parent_id: string | null;
  creator_type: ActorType;
  creator_id: string;
  creator_name?: string;
  assignee_type: ActorType | null;
  assignee_id: string | null;
  assignee_name?: string;
  created_at: string;
}

export interface GoalUpdate {
  id: string;
  goal_id: string;
  kind: 'comment' | 'system';
  author_type: ActorType;
  author_id: string;
  author_name: string;
  run_id: string | null;
  content: string;
  /** 平台写的句子的文案 key + 参数（界面按语言渲染）；人写的、老记录解析不了的为空 */
  details?: PlatformDetails | null;
  event: string;
  created_at: string;
}

export type LedgerEntryKind = 'milestone' | 'attempt' | 'fact';

export interface LedgerEntry {
  id: string;
  goal_id: string;
  kind: LedgerEntryKind;
  title: string;
  detail: string;
  status: string;
  parent_id: string | null;
  position: number;
  iteration_id: string | null;
  author_type: ActorType;
  author_id: string;
  author_name: string;
  created_at: string;
  updated_at: string;
}

export interface GoalLedger {
  milestones: LedgerEntry[];
  attempts: LedgerEntry[];
  facts: LedgerEntry[];
}

export type IterationRole = 'work' | 'restart' | 'escalate';
export type IterationPhase = 'running' | 'work' | 'evaluating' | 'done' | 'abandoned';

export interface GoalIteration {
  id: string;
  seq: number;
  role: IterationRole;
  run_id: string | null;
  reasons: string[];
  phase: IterationPhase;
  /** 负责人交上来的完成审计；空 = 本轮没交 */
  submission: string;
  evaluation_run_id: string | null;
  verdict: GoalVerdict | null;
  passed: number | null;
  total: number | null;
  progress: boolean | null;
  ladder_level: number;
  ledger_missing: boolean;
  /** 负责人这一轮收尾交代的下一步（ADR-0047）；没交代是 null（算接着干） */
  next: GoalNext | null;
  tokens: number;
  started_at: string;
  finished_at: string | null;
}

/** 负责人一轮收尾交代的下一步（goals.parse_next）：在等哪几个任务（id）、到哪天再看 */
export interface GoalNext {
  action: 'continue' | 'wait';
  issues?: string[];
  until?: string | null;
  reason?: string;
}

/** 详情里的「现在在干什么 / 等什么」，形状照 goal_engine.wait_state()。 */
export type GoalWait =
  | { kind: 'paused'; reason: PauseReason }
  | { kind: 'starting' }
  | { kind: 'waiting'; issues: string[]; until: string | null; reason: string; since: string }
  | { kind: 'throttled'; until: string; limit: number }
  | { kind: 'stalled'; since: string }
  | { kind: 'retry'; until: string }
  | { kind: 'iterating'; iteration: number; role: IterationRole; run_id: string | null; run_status: string | null }
  | { kind: 'quota'; iteration: number; role: IterationRole; until: string }
  | { kind: 'work'; iteration: number; role: IterationRole; runs: number }
  | { kind: 'evaluating'; iteration: number; role: IterationRole; run_id: string | null };

export interface GoalUsage {
  cost_usd?: number;
  run_count?: number;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  total_seconds?: number;
  duration_count?: number;
  failed_count?: number;
  cancelled_count?: number;
  issue_count?: number;
  unpriced_models?: string[];
  total_tokens?: number;
  burn_per_day?: number;
  budget?: { goal_id: string; limit: number; used: number } | null;
}

export type GoalSituation = 'stalled' | 'waiting';

/** 目标卡在的一件事（goals.goal_blockers）：要人做事的那个阻塞任务，以及在等它的目标下任务 */
export interface GoalBlocker {
  issue_id: string;
  identifier: string;
  title: string;
  owner_type: 'member' | 'employee' | null;
  owner_id: string | null;
  ask: string;
  waiting: string[];
}

export interface GoalDetail extends TeamGoal {
  blockers: GoalBlocker[];
  issues: GoalIssue[];
  updates: GoalUpdate[];
  usage: GoalUsage | null;
  /** 最近一次评估；没评估过 null */
  evaluation: GoalEvaluation | null;
  iterations: GoalIteration[];
  ledger: GoalLedger;
  wait: GoalWait | null;
  merge_requests: GoalMergeRequest[];
}

export const usageTokens = (usage: GoalUsage | null | undefined): number =>
  usage ? (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0) + (usage.cache_read_tokens ?? 0) + (usage.cache_creation_tokens ?? 0) : 0;

/** 截止日期（YYYY-MM-DD）离今天还有几个自然日：0 = 今天到期，负数 = 已过期几天 */
export function daysUntil(due: string, now = new Date()): number {
  const [y, m, d] = due.split('-').map(Number);
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) / 86_400_000);
}

/** 目标下的任务完成了几个：已关闭（取消）的不算在内 */
export function issueProgress(issues: GoalIssue[]): { done: number; total: number } {
  const open = issues.filter((i) => i.status_category !== 'closed');
  return { done: open.filter((i) => i.status_category === 'done').length, total: open.length };
}

/**
 * 推进中的目标眼下停着：被暂停（要人点继续或回复），或在等任务有结果 / 上一轮没进展在等动静（有动静会自己接着推）。
 * 界面上一律算「已暂停」，原因在详情页的横幅里说。
 */
export const isHalted = (goal: Pick<TeamGoal, 'status' | 'paused' | 'situation'>): boolean =>
  goal.status === 'running' && (goal.paused || goal.situation !== null);

/** 列表分组：停着的单独一组「已暂停」排最前（ADR-0042），其余按状态（进行中 → 已达成 → 已取消）；空组不出，组内按更新时间倒序。 */
export type GoalGroup = 'paused' | GoalStatus;
export function groupGoals(goals: TeamGoal[]): { group: GoalGroup; goals: TeamGoal[] }[] {
  const groupOf = (g: TeamGoal): GoalGroup => (isHalted(g) ? 'paused' : g.status);
  return (['paused', ...GOAL_STATUSES] as const).map((group) => ({
    group,
    goals: goals.filter((g) => groupOf(g) === group).sort((a, b) => (b.updated_at ?? '').localeCompare(a.updated_at ?? '')),
  })).filter((g) => g.goals.length > 0);
}

/** 服务端「目标已修改」那条时间线的内容是改了哪些字段：`<字段>, <字段>`（goals.py ``goal_changed``）。 */
export const changedFields = (content: string): string[] => content.split(',').map((f) => f.trim()).filter(Boolean);

export interface GoalActions {
  pause: boolean;
  reopen: boolean;
  cancel: boolean;
  /** 改五段、额度、截止日期、负责人 */
  manage: boolean;
  resume: boolean;
}

/**
 * 详情页头的操作按钮（和服务端权限同口径）：暂停 / 继续 / 重开 / 取消 / 改目标给提出人和团队空间 owner / admin。
 * 达成只由评估判，没有手动达成（ADR-0042）。
 * 达成之后只能重开，取消之后什么都没有。
 */
export function goalActions(
  goal: Pick<TeamGoal, 'status' | 'proposer_id' | 'paused' | 'situation'>,
  meId: string | undefined,
  role: string | undefined,
): GoalActions {
  const proposer = !!meId && meId === goal.proposer_id;
  const manager = proposer || role === 'owner' || role === 'admin';
  const running = goal.status === 'running';
  return {
    // 在等 / 卡住的也显示成已暂停，不再给「暂停」；它们靠回复叫醒，「继续」只对真暂停
    pause: manager && running && !isHalted(goal),
    reopen: manager && goal.status === 'achieved',
    cancel: manager && running,
    manage: manager && running,
    resume: manager && running && goal.paused,
  };
}

/** 「进展」里一行：一条时间线记录，或一轮（每轮压成一行） */
export type TimelineEntry = { at: string; update: GoalUpdate } | { at: string; iteration: GoalIteration };

/** 这几种系统记录都属于某一轮（交审计、评估没过、评估判达成、换路开新一轮），已经并进那一轮的一行里，不再单列 */
const ROUND_EVENTS = new Set(['submitted', 'evaluation_failed', 'achieved', 'ladder']);

/** 时间线和每一轮按时间合成一条「进展」，旧的在上 */
export function timelineEntries(updates: GoalUpdate[], iterations: GoalIteration[]): TimelineEntry[] {
  const entries: TimelineEntry[] = [
    ...updates.filter((u) => !(u.kind === 'system' && ROUND_EVENTS.has(u.event))).map((u) => ({ at: u.created_at, update: u })),
    ...iterations.map((it) => ({ at: it.started_at, iteration: it })),
  ];
  return entries.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

/** 新建 / 修改目标时的五段：最终目标（标题）和达成条件必填。 */
export interface GoalSectionsDraft {
  title: string;
  description: string;
  scope: string;
  constraints: string;
  done_when: string;
  stop_if: string;
}

export const sectionsReady = (d: Pick<GoalSectionsDraft, 'title' | 'done_when'>) => !!d.title.trim() && !!d.done_when.trim();

/** 额度上限输入：留空 = 不限，否则是 1 到 10^15 之间的整数（与后端上限一致） */
export const validBudget = (s: string) => !s.trim() || (Number.isInteger(Number(s)) && Number(s) >= 1 && Number(s) <= 1e15);

/** 额度输入框的值 → 接口的 token_budget：留空是不限（null） */
export const budgetValue = (s: string): number | null => (s.trim() ? Number(s) : null);

export interface IssueNode {
  issue: GoalIssue;
  children: IssueNode[];
}

/** 任务树：父任务不在这个目标里的当根；顺序照接口给的。 */
export function buildIssueTree(issues: GoalIssue[]): IssueNode[] {
  const ids = new Set(issues.map((i) => i.id));
  const nodes = new Map(issues.map((i) => [i.id, { issue: i, children: [] as IssueNode[] }]));
  const roots: IssueNode[] = [];
  for (const issue of issues) {
    const node = nodes.get(issue.id)!;
    if (issue.parent_id && ids.has(issue.parent_id) && issue.parent_id !== issue.id) nodes.get(issue.parent_id)!.children.push(node);
    else roots.push(node);
  }
  return roots;
}

export interface MilestoneNode {
  entry: LedgerEntry;
  children: MilestoneNode[];
}

/** 里程碑树：父里程碑不在这一组里的当根；顺序照接口给的。 */
export function milestoneTree(entries: LedgerEntry[]): MilestoneNode[] {
  const ids = new Set(entries.map((e) => e.id));
  const nodes = new Map(entries.map((e) => [e.id, { entry: e, children: [] as MilestoneNode[] }]));
  const roots: MilestoneNode[] = [];
  for (const entry of entries) {
    const node = nodes.get(entry.id)!;
    if (entry.parent_id && ids.has(entry.parent_id) && entry.parent_id !== entry.id) nodes.get(entry.parent_id)!.children.push(node);
    else roots.push(node);
  }
  return roots;
}

/** 团队空间的目标列表；`goal:*` / `goal_update:*` / `goal_ledger:*` / `goal_iteration:*` 事件由实时同步失效。 */
export function useGoals(spaceId: string, params: Record<string, string> = {}): { goals: TeamGoal[]; loaded: boolean; error: Error | null; refresh: () => void } {
  const query = useQuery(goalListOptions(spaceId, qs(params)), teamQueryClient);
  const { refetch } = query;
  const refresh = useCallback(() => void refetch(), [refetch]);
  return { goals: query.data ?? NO_GOALS, loaded: !query.isPending, error: query.error, refresh };
}

const NO_GOALS: TeamGoal[] = [];
