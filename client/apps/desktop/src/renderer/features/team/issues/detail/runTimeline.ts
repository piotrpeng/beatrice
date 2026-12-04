/**
 * 任务的运行时间线（照 Multica issue-run-timeline，口径从费用换成 token）：侧栏的迷你 token 柱和「运行记录」弹窗画的全是这里算出来的数，
 * 组件只管把数映射成像素。数据全来自 `run_view`（每次运行自带 usage / model / 各时间点），不另取接口。
 * 没有用量记录的运行是「没数」，不是「零」；还在跑的运行结束前是 0。
 */
import type { TeamRun } from '../types';
import { hasUsage, runStartMs, runTokens } from './runTime';

const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const ACTIVE = new Set(['queued', 'dispatched', 'waiting_local_directory', 'running']);

/** 单次运行要占整个任务 token 的这个比例以上，累计图才点名它；比例太小时点名只是在指一堆差不多的小步骤里的噪声 */
const PEAK_MIN_SHARE = 0.15;

export interface TimelineRun {
  run: TeamRun;
  startMs: number;
  /** 结束时间；还在跑的取 now */
  endMs: number;
  active: boolean;
  cost: number;
  /** 有用量记录（false = 没数，画虚线而不是 $0） */
  priced: boolean;
  tokens: number;
  /** 真正开始工作到结束；没开始过 / 还在跑的是 null */
  workedMs: number | null;
}

export interface TokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export interface RunTimeline {
  /** 最早的在前 */
  runs: TimelineRun[];
  totalCost: number;
  pricedCount: number;
  tokens: TokenTotals;
  /** 已结束运行的工作时长之和 */
  agentMs: number;
  /** 第一次开始到最后一次结束（还有在跑的算到 now） */
  elapsedMs: number;
  failedCount: number;
  cancelledCount: number;
  activeCount: number;
  /** 每次已结束运行完成后的累计用量，按完成先后 */
  cumulative: { t: number; tokens: number; cost: number; work: number }[];
  maxRunTokens: number;
  /** 单次用 token 最多、且够显眼的那次 */
  peak: TimelineRun | null;
}

export function buildRunTimeline(all: readonly TeamRun[], nowMs: number): RunTimeline {
  const runs: TimelineRun[] = [];
  for (const run of all) {
    const active = ACTIVE.has(run.status);
    if (!active && !TERMINAL.has(run.status)) continue;
    const startMs = runStartMs(run);
    if (startMs == null) continue;
    const done = run.completed_at ? Date.parse(run.completed_at) : NaN;
    const endMs = active ? Math.max(nowMs, startMs) : Math.max(Number.isNaN(done) ? startMs : done, startMs);
    const started = run.started_at ? Date.parse(run.started_at) : NaN;
    runs.push({
      run,
      startMs,
      endMs,
      active,
      cost: run.usage?.cost_usd ?? 0,
      priced: hasUsage(run),
      tokens: run.usage ? runTokens(run.usage) : 0,
      workedMs: active || Number.isNaN(started) ? null : Math.max(0, endMs - started),
    });
  }
  runs.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  const tokens: TokenTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let totalCost = 0;
  let pricedCount = 0;
  let agentMs = 0;
  let maxRunTokens = 0;
  let failedCount = 0;
  let cancelledCount = 0;
  let activeCount = 0;
  for (const r of runs) {
    if (r.priced && r.run.usage) {
      const u = r.run.usage;
      totalCost += r.cost;
      pricedCount += 1;
      maxRunTokens = Math.max(maxRunTokens, r.tokens);
      tokens.input += u.input_tokens;
      tokens.output += u.output_tokens;
      tokens.cacheRead += u.cache_read_tokens;
      tokens.cacheWrite += u.cache_creation_tokens;
      tokens.total += r.tokens;
    }
    if (r.workedMs != null) agentMs += r.workedMs;
    if (r.run.status === 'failed') failedCount += 1;
    else if (r.run.status === 'cancelled') cancelledCount += 1;
    else if (r.active) activeCount += 1;
  }

  const cumulative: RunTimeline['cumulative'] = [];
  let tokensSoFar = 0;
  let costSoFar = 0;
  let workSoFar = 0;
  for (const r of runs.filter((x) => !x.active && (x.priced || x.workedMs != null)).sort((a, b) => a.endMs - b.endMs || a.startMs - b.startMs)) {
    tokensSoFar += r.tokens;
    costSoFar += r.cost;
    workSoFar += r.workedMs ?? 0;
    cumulative.push({ t: r.endMs, tokens: tokensSoFar, cost: costSoFar, work: workSoFar });
  }
  const peak = runs.reduce<TimelineRun | null>((best, r) => (r.priced && (!best || r.tokens > best.tokens) ? r : best), null);

  return {
    runs,
    totalCost,
    pricedCount,
    tokens,
    agentMs,
    elapsedMs: runs.length ? Math.max(...runs.map((r) => r.endMs)) - runs[0].startMs : 0,
    failedCount,
    cancelledCount,
    activeCount,
    cumulative,
    maxRunTokens,
    peak: peak && tokens.total > 0 && peak.tokens / tokens.total >= PEAK_MIN_SHARE && pricedCount > 1 ? peak : null,
  };
}

/** 迷你柱的最少 / 最多柱数（照 Multica 的 MIN_BAR_SLOTS / MAX_BAR_SLOTS）：运行少时留空位，多了只画最近的 */
export const MIN_BAR_SLOTS = 20;
export const MAX_BAR_SLOTS = 30;

/** 迷你柱的高度占比：按单次最高 token 定比例，没数的 / 零 token 的给个小桩 */
export function barRatio(r: TimelineRun, maxRunTokens: number): number {
  return r.priced && maxRunTokens > 0 ? r.tokens / maxRunTokens : 0;
}
