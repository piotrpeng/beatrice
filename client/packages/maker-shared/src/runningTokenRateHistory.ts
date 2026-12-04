// Modified by the Kwork project.
import { normalizeGenerationTrace, type GenerationTrace } from './generationTrace.js';

interface RateCounters {
  durationMs: number;
  outputTokens: number;
}

export interface RateSample extends RateCounters {
  /** Cumulative measured generation time across turns, excluding unmeasured gaps. */
  durationMs: number;
  rate: number;
  turnStartedAt?: number | null;
}

// Millisecond-scale usage batches are not meaningful throughput measurements.
const MIN_SAMPLE_DURATION_MS = 1000;
export const RATE_SAMPLE_FRESH_MS = 60_000;

export interface RateHistory {
  startedAt: number | null;
  baseline: RateCounters | null;
  // Track resets even while the measurement baseline waits for a full window.
  lastReport: RateCounters | null;
  samples: RateSample[];
  peak: number;
  latestRate: number | null;
  latestSampleAt?: number;
  speedOffsetMs?: number;
  speedElapsedMs?: number;
  trace?: GenerationTrace;
  lastHostMeasurement?: Pick<TokenSpeedSnapshot, 'elapsedMs' | 'tokens' | 'rate'>;
}

export function emptyRateHistory(startedAt: number | null): RateHistory {
  return {
    startedAt,
    baseline: null,
    lastReport: null,
    samples: [],
    peak: 0,
    latestRate: null,
  };
}

const MAX_RATE_SAMPLES = 60;

/** Real usage reports are sparse: this is the latest measured interval, not an instantaneous rate. */
export function recordRunningTokenRate(
  history: RateHistory,
  input: {
    startedAt: number | null;
    outputTokens: number;
    generationDurationMs: number;
    generationReliable: boolean;
    now?: number;
  },
): RateHistory {
  const { outputTokens, generationDurationMs, generationReliable } = input;
  // Terminal status clears startedAt before the status bar finishes its linger/fade.
  // Keep its identity so a final paired usage report can still be recorded.
  const startedAt = input.startedAt ?? history.startedAt;
  const previous = history.lastReport;
  const reset =
    history.startedAt !== startedAt ||
    (previous !== null &&
      (generationDurationMs < previous.durationMs ||
        outputTokens < previous.outputTokens));
  // Reset only the measurement baseline; completed intervals remain in the chart.
  const current = reset
    ? {
        ...history,
        startedAt,
        baseline: null,
        lastReport: null,
        latestRate: null,
        latestSampleAt: undefined,
        peak: history.startedAt === startedAt ? history.peak : 0,
        speedOffsetMs: undefined,
        speedElapsedMs: undefined,
        trace: undefined,
        lastHostMeasurement: undefined,
      }
    : history;
  if (
    !generationReliable ||
    startedAt === null ||
    !Number.isFinite(outputTokens) ||
    !Number.isFinite(generationDurationMs) ||
    outputTokens < 0 ||
    generationDurationMs < 0
  ) {
    return current.baseline || current.lastReport || current.latestRate !== null
      ? { ...current, baseline: null, lastReport: null, latestRate: null }
      : current;
  }
  if (
    previous?.durationMs === generationDurationMs &&
    previous.outputTokens === outputTokens &&
    !reset
  ) {
    return current;
  }
  const baseline = { durationMs: generationDurationMs, outputTokens };
  const observed = { ...current, lastReport: baseline };
  if (!current.baseline) {
    // Opening midway through a turn must not label its cumulative average as a recent sample.
    return { ...observed, baseline };
  }
  const durationDelta = generationDurationMs - current.baseline.durationMs;
  const tokenDelta = outputTokens - current.baseline.outputTokens;
  // A time-only refresh cannot close a token interval: the matching usage may
  // arrive later in a batch. Keep both counters anchored to the last sample.
  // An explicitly empty output stream can still measure zero throughput.
  if (outputTokens > 0 && outputTokens === previous?.outputTokens)
    return observed;
  if (durationDelta === 0) {
    // A corrected count without a matching time cannot produce a rate.
    return { ...observed, baseline };
  }
  // Keep accumulating both counters, including at completion. An unfinished
  // window must not replace the last valid rate or inflate the observed peak.
  if (durationDelta < MIN_SAMPLE_DURATION_MS) return observed;
  const rate = (tokenDelta * 1000) / durationDelta;
  if (!Number.isFinite(rate)) return { ...observed, baseline };
  const samples = [
    ...current.samples.slice(-(MAX_RATE_SAMPLES - 1)),
    {
      durationMs: (current.samples.at(-1)?.durationMs ?? 0) + durationDelta,
      outputTokens,
      rate,
      turnStartedAt: startedAt,
    },
  ];
  return {
    ...observed,
    baseline,
    samples,
    peak: Math.max(...samples.filter((sample) => sample.turnStartedAt === startedAt).map((sample) => sample.rate)),
    latestRate: rate,
    latestSampleAt: input.now ?? Date.now(),
  };
}

const MAX_CACHED_SESSIONS = 20;

/**
 * 进程内按会话缓存速度历史：切到其他任务再切回同一任务时图表不清零。
 * 刻意不落盘（磁盘持久化超出本功能边界），应用重启后自然清零。
 */
const rateHistoryBySession = new Map<string, RateHistory>();
export function loadCachedRateHistory(sessionKey: string): RateHistory | null {
  const cached = rateHistoryBySession.get(sessionKey);
  if (!cached) return null;
  // Map 按插入序迭代：读到的会话移到队尾，淘汰从队头取最久未用的。
  rateHistoryBySession.delete(sessionKey);
  rateHistoryBySession.set(sessionKey, cached);
  return cached;
}

export function saveCachedRateHistory(
  sessionKey: string,
  history: RateHistory,
): void {
  // 没有采样点就没有可恢复的图表，不必占缓存名额。
  if (history.samples.length === 0) return;
  rateHistoryBySession.delete(sessionKey);
  rateHistoryBySession.set(sessionKey, history);
  while (rateHistoryBySession.size > MAX_CACHED_SESSIONS) {
    const oldestKey = rateHistoryBySession.keys().next().value;
    if (oldestKey === undefined) break;
    rateHistoryBySession.delete(oldestKey);
  }
}

/** 整体清空；供测试与将来的登出/数据清理流程使用。 */
export function clearRateHistoryCache(): void {
  rateHistoryBySession.clear();
}

export interface RateMark {
  durationMs: number;
  thinkingTokens: number | null;
  requests: number;
}

export interface TokenSpeedRequestMark {
  index: number;
  atMs: number;
  thinkingTokens?: number;
  outputTokens?: number;
}

/** The calibrated generation measurement used by the footer and its history. */
export interface TokenSpeedSnapshot {
  /** Sliding-window rate while streaming; final average once the turn ended. */
  rate: number;
  /** Tokens / elapsed generation time (snapped to real output at turn end). */
  average: number;
  tokens: number;
  /** Generation time excluding tool pauses. */
  elapsedMs: number;
  streaming: boolean;
  /** Highest measured recent speed in this product turn; old hosts omit it. */
  peak?: number;
  /** Display-only cumulative output when some reported tokens had no matching model time. */
  totalOutputTokens?: number;
  request?: TokenSpeedRequestMark;
  trace?: GenerationTrace;
}

export function readTokenSpeedSnapshot(value: unknown): TokenSpeedSnapshot | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const speed = value as Partial<TokenSpeedSnapshot>;
  const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  if (!finite(speed.rate) || !finite(speed.average) || !finite(speed.tokens) ||
    !finite(speed.elapsedMs) || typeof speed.streaming !== 'boolean') return undefined;
  const trace = normalizeGenerationTrace(speed.trace);
  return { rate: speed.rate, average: speed.average, tokens: speed.tokens,
    ...(trace ? { trace } : {}),
    elapsedMs: speed.elapsedMs, streaming: speed.streaming,
    ...(finite(speed.totalOutputTokens) && speed.totalOutputTokens >= speed.tokens
      ? { totalOutputTokens: speed.totalOutputTokens } : {}),
    ...(finite(speed.peak) ? { peak: speed.peak } : {}) };
}

/** Record a host speed snapshot into the same chart model as counter samples. */
export function recordTokenSpeed(
  history: RateHistory,
  input: { startedAt: number | null; speed: TokenSpeedSnapshot; now?: number },
): RateHistory {
  const { speed } = input;
  const startedAt = input.startedAt ?? history.startedAt;
  // A new turn restarts the host clock; keep earlier points and continue the axis after them.
  // Within the same turn, provisional wait credit can be trimmed down once a real speed settles.
  const sameTurn = startedAt !== null && history.startedAt === startedAt;
  const reset = history.startedAt !== startedAt || history.speedOffsetMs === undefined ||
    (!sameTurn && speed.elapsedMs < (history.speedElapsedMs ?? 0));
  const lastSampleDuration = history.samples.at(-1)?.durationMs;
  const baseOffset = reset ? (lastSampleDuration ?? 0) : (history.speedOffsetMs ?? 0);
  // Keep plotted points monotonic when a mid-turn settle rewinds elapsedMs so sampling does not stall.
  const offset = !reset &&
    lastSampleDuration !== undefined &&
    baseOffset + speed.elapsedMs < lastSampleDuration
    ? lastSampleDuration - speed.elapsedMs
    : baseOffset;
  const measured = speed.streaming && speed.rate > 0;
  const previousMeasurement = reset ? undefined : history.lastHostMeasurement;
  const repeatedMeasurement = previousMeasurement?.elapsedMs === speed.elapsedMs &&
    previousMeasurement.tokens === speed.tokens && previousMeasurement.rate === speed.rate;
  const next: RateHistory = {
    ...history,
    startedAt,
    baseline: null,
    lastReport: null,
    speedOffsetMs: offset,
    speedElapsedMs: speed.elapsedMs,
    trace: speed.trace ?? (reset ? undefined : history.trace),
    lastHostMeasurement: measured
      ? { elapsedMs: speed.elapsedMs, tokens: speed.tokens, rate: speed.rate }
      : previousMeasurement,
    peak: Math.max(history.startedAt !== startedAt ? 0 : history.peak, speed.peak ?? 0,
      speed.streaming ? speed.rate : 0),
    // The final average has its own UI field. It is not a new recent-speed sample.
    // While a new request warms up (streaming with rate 0), clear any stale previous-request rate.
    latestRate: speed.streaming
      ? (speed.rate > 0 ? speed.rate : null)
      : (reset ? null : history.latestRate),
    latestSampleAt: measured && !repeatedMeasurement
      ? (input.now ?? Date.now())
      : (reset ? undefined : history.latestSampleAt),
  };
  const at = offset + speed.elapsedMs;
  const lastAt = reset ? offset : (lastSampleDuration ?? offset);
  if (!speed.streaming || speed.rate <= 0 || at - lastAt < MIN_SAMPLE_DURATION_MS) return next;
  const samples = [
    ...history.samples.slice(-(MAX_RATE_SAMPLES - 1)),
    { durationMs: at, outputTokens: speed.tokens, rate: speed.rate, turnStartedAt: startedAt },
  ];
  return { ...next, samples };
}
