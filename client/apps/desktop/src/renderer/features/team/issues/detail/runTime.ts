/**
 * 运行的计时（照 Multica 执行日志）：开始工作的时间，没有就取派发时间，再没有取创建时间；
 * 还在跑的运行每秒走一次，结束的运行取开始到结束。
 */
import { useEffect, useState } from 'react';

import type { TeamRun, TeamRunUsage } from '../types';

function ms(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const v = Date.parse(iso);
  return Number.isNaN(v) ? null : v;
}

export function runStartMs(run: TeamRun): number | null {
  return ms(run.started_at) ?? ms(run.dispatched_at) ?? ms(run.created_at);
}

/** 运行耗时：没结束的算到 now；没开始工作的（排队中取创建时间）也算等了多久 */
export function runElapsedMs(run: TeamRun, now: number): number | null {
  const start = runStartMs(run);
  if (start == null) return null;
  const end = ms(run.completed_at) ?? now;
  return Math.max(0, end - start);
}

/** 真正开始工作到结束的耗时（排队时间不算）；没开始工作的运行返回 null */
export function runWorkedMs(run: TeamRun): number | null {
  const start = ms(run.started_at);
  const end = ms(run.completed_at);
  return start == null || end == null ? null : Math.max(0, end - start);
}

/** enabled 时每秒刷新一次，返回当前毫秒时间 */
export function useNow(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [enabled]);
  return now;
}

export const runTokens = (u: TeamRunUsage) => u.input_tokens + u.output_tokens + u.cache_read_tokens + u.cache_creation_tokens;

/** 这次运行有没有用量记录：没有就是「没数据」，不是「免费」 */
export const hasUsage = (run: TeamRun) => Boolean(run.usage && runTokens(run.usage) > 0);

export const hasRunCost = (run: TeamRun) => hasUsage(run) && run.usage?.cost_breakdown != null;

/** 右栏执行日志的锚点：头部「N 个数字员工工作中」点了滚过去 */
export const EXECUTION_LOG_ID = 'team-issue-execution-log';

/** 模型名去掉厂商前缀和日期后缀：anthropic/claude-sonnet-4-5-20250929 → claude-sonnet-4-5 */
export function shortModel(model: string | undefined): string {
  return (model ?? '').split('/').pop()!.replace(/-\d{8}$/, '');
}
