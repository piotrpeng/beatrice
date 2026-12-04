import type { UsageTracker } from '../shared/usage-tracker.js';
import { sampleGenerationDuration } from '../shared/live-generation-snapshot.js';
import {
  resetCodexGenerationTiming, finalizeCodexGenerationTurn, codexGenerationDurationMs,
  type CodexRuntimeState,
} from './translator.js';
import type { TokenUsageBreakdown, ThreadTokenUsageUpdatedNotification } from './app-server/protocol.js';

export interface CodexUsageCursor {
  generation: string | number;
  total: TokenUsageBreakdown;
}

/** Shared provider accounting boundary for Solo and detached Team replay. */
export function ingestCodexUsage(
  params: ThreadTokenUsageUpdatedNotification['params'],
  tracker: UsageTracker,
  rt: CodexRuntimeState,
  cursors: Map<string, CodexUsageCursor>,
  generation: string | number,
  model: string | undefined,
  priceVariant: 'standard' | 'priority',
): boolean {
  const last = params.tokenUsage?.last;
  const total = params.tokenUsage?.total;
  if (!last || !total) return false;
  const previous = cursors.get(params.threadId);
  const previousTotal = previous?.generation === generation ? previous.total : undefined;
  const cached = last.cachedInputTokens ?? 0;
  const cacheWrite = last.cacheWriteInputTokens ?? 0;
  const hasBillableLast = last.inputTokens > 0 || cached > 0 || cacheWrite > 0 ||
    last.outputTokens > 0 || last.reasoningOutputTokens > 0;
  if (!hasBillableLast || !Number.isFinite(total.totalTokens) || total.totalTokens <= 0 ||
    (previousTotal !== undefined && total.totalTokens <= previousTotal.totalTokens)) return false;
  cursors.set(params.threadId, { generation, total: { ...total } });
  tracker.ingestApiCallUsage({
    inputTokens: Math.max(0, (last.inputTokens ?? 0) - cached - cacheWrite),
    outputTokens: last.outputTokens ?? 0,
    cacheReadTokens: cached,
    cacheCreateTokens: cacheWrite,
    reasoningTokens: last.reasoningOutputTokens ?? 0,
    model,
    priceVariant,
  });
  if (last.outputTokens > 0) {
    rt.generationOutputDurationMs = sampleGenerationDuration(rt.generationDurationMs, rt.generationStartedAt);
  }
  return true;
}

export function beginCodexConversationTurn(rt: CodexRuntimeState): void {
  resetCodexGenerationTiming(rt);
  rt.samplingSegments.clear();
  rt.lastAuthErrorKey = null;
  rt.networkRetryNotice = null;
}

/** Capture request segments before endTurn clears the tracker. */
export function captureCodexDoneUsage(
  tracker: UsageTracker,
  rt: CodexRuntimeState,
  turn: { id: string; durationMs?: number | null },
) {
  const usage = tracker.getTurnUsage();
  const segments = tracker.getTurnUsageSegments();
  finalizeCodexGenerationTurn(rt, turn.id);
  const duration = codexGenerationDurationMs(rt);
  const generationTrace = rt.generationTimingReliable ? rt.generationSpeed.trace() : undefined;
  return {
    promptTokens: usage.input,
    completionTokens: usage.output,
    reasoningTokens: segments.reduce((sum, segment) => sum + (segment.reasoningTokens ?? 0), 0),
    cachedTokens: usage.cacheRead,
    cacheCreationTokens: usage.cacheCreate,
    segments,
    ...(generationTrace ? { generationTrace } : {}),
    ...(duration !== undefined ? {
      durationMs: usage.output > 0 ? rt.generationOutputDurationMs || undefined : duration,
    } : {}),
    ...(typeof turn.durationMs === 'number' && Number.isFinite(turn.durationMs)
      ? { turnDurationMs: turn.durationMs } : {}),
  };
}

/** The provider turn ownership guard, shared with Solo's pending-start quarantine. */
export function shouldIgnoreCodexTurnEvent(turnId: string | null | undefined, state: {
  currentTurnId?: string | null;
  completedTurnIds: ReadonlySet<string>;
  terminalErroredTurnIds?: ReadonlySet<string>;
  bufferedOrphanTurnIds?: ReadonlySet<string>;
  isIdleOrphanTurnId?: (id: string) => boolean;
  onIdleOrphan?: (id: string) => void;
}): boolean {
  if (!turnId) return false;
  if (state.completedTurnIds.has(turnId) || state.terminalErroredTurnIds?.has(turnId) ||
    state.bufferedOrphanTurnIds?.has(turnId)) return true;
  if (state.isIdleOrphanTurnId?.(turnId)) {
    state.onIdleOrphan?.(turnId);
    return true;
  }
  return state.currentTurnId != null && turnId !== state.currentTurnId;
}

export const collabTerminalItemKey = (
  turnId: string | null | undefined,
  item: unknown,
): string | undefined => {
  if (!turnId) return undefined;
  if (!item || typeof item !== 'object') return undefined;
  const candidate = item as { id?: unknown; type?: unknown; status?: unknown };
  if (
    candidate.type !== 'collabAgentToolCall' ||
    (candidate.status !== 'completed' && candidate.status !== 'failed') ||
    typeof candidate.id !== 'string' ||
    candidate.id.length === 0
  ) return undefined;
  return `${turnId}:${candidate.id}`;
};


export function allowLateCodexCollabTerminal(
  key: string | undefined, turnId: string,
  completed: ReadonlySet<string>, errored?: ReadonlySet<string>,
): boolean {
  return !!key && (completed.has(turnId) || errored?.has(turnId) === true);
}
