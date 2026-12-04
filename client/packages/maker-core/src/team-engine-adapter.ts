import type { AgentEvent } from './types/events.js';
import type { AsyncQueue } from './agents/shared/async-queue.js';
import { createCodexTurnDiffProjector } from './agents/codex/turn-diff.js';
import { createSubagentLiveCardTracker, type SubagentLiveCardUpdate } from './agents/codex/subagent-live-cards.js';
import { readCodexSubagentSpawnRegistration, statusTextForItem } from './agents/codex/translator.js';
import { UsageTracker } from './agents/shared/usage-tracker.js';
import { resetClaudeGenerationTiming } from './agents/claude-code/generation-timing.js';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import {
  translateSdkMessage, newRuntimeState, newClaudeTurnState, beginClaudeConversationTurn, finalizeClaudeTurn,
  type RuntimeState, type TranslateContext,
} from './agents/claude-code/translator.js';
import {
  newCodexRuntimeState, beginCodexGenerationTurn, resetCodexGenerationTiming,
  translateItemNotification, translateAgentMessageDelta, translateReasoningSummaryTextDelta,
  translateReasoningSummaryPartAdded, translateReasoningTextDelta, translateErrorNotification,
  translatePlanUpdatedNotification, translateAccountRateLimitsUpdated, finishCodexSamplingTurn,
  type CodexTranslateContext,
} from './agents/codex/translator.js';
import {
  ingestCodexUsage, captureCodexDoneUsage, beginCodexConversationTurn, shouldIgnoreCodexTurnEvent, collabTerminalItemKey, allowLateCodexCollabTerminal, type CodexUsageCursor,
} from './agents/codex/conversation-state.js';

export type TeamEngine = 'claude' | 'codex';
export interface TeamRunIdentity { run_id: string; generation: string }
export interface TeamEngineStart extends TeamRunIdentity {
  engine: TeamEngine;
  model?: string;
  contextWindow?: number;
  freshExecution?: boolean;
}
export interface TeamEngineInput extends TeamRunIdentity {
  engine: TeamEngine;
  direction: 'inbound' | 'outbound';
  event: unknown;
}
export interface TeamEngineFinish extends TeamRunIdentity {
  status: 'completed' | 'failed' | 'cancelled';
  error?: string;
}
export interface TeamEngineDiagnostic {
  code: 'invalid_event' | 'ignored_event' | 'unknown_run' | 'translation_failed';
  message: string;
}
export interface TeamEngineAdapter {
  start(input: TeamEngineStart): AgentEvent[];
  accept(input: TeamEngineInput): AgentEvent[];
  finish(input: TeamEngineFinish): AgentEvent[];
  reset(): void;
  dispose(): void;
}

type RecordValue = Record<string, unknown>;
function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as RecordValue : undefined;
}
function rpcId(value: unknown): value is string | number {
  return typeof value === 'string' || typeof value === 'number' && Number.isFinite(value);
}
interface Execution {
  tracker: UsageTracker;
  claude: RuntimeState;
  codex: CodexTranslateContext['rt'];
  cursors: Map<string, CodexUsageCursor>;
  cards: ReturnType<typeof createSubagentLiveCardTracker>;
  childTasks: Map<string, string>;
  childParents: Map<string, string>;
}
interface Run {
  input: TeamEngineStart;
  execution: Execution;
  tracker: UsageTracker;
  claude: TranslateContext;
  codex: CodexTranslateContext;
  pending: Map<string, { method: string; direction: TeamEngineInput['direction'] }>;
  providerTurns: Set<string>;
  handledCollabTerminals: Set<string>;
  activeTurn?: string;
  /** Last foreground status text; usage refreshes repeat it instead of resetting to Running. */
  statusText: string;
  rootThread?: string;
  cwd: string;
  diff: ReturnType<typeof createCodexTurnDiffProjector>;
  childTerminals: Set<string>;
  childRuntimes: Map<string, CodexTranslateContext>;
  done: boolean;
  finished: boolean;
}
const DIAGNOSTICS: Record<TeamEngineDiagnostic['code'], string> = {
  invalid_event: 'Invalid provider conversation event.',
  ignored_event: 'Provider event is outside the conversation allowlist.',
  unknown_run: 'No matching started Team run.',
  translation_failed: 'Provider conversation event could not be translated.',
};
// Only these RPC responses may be inspected. Authentication/configuration responses
// never enter a translator, even when their payload resembles a conversation event.
const CLIENT_METHODS = new Set(['thread/start', 'thread/resume', 'turn/start', 'turn/interrupt']);
const SERVER_METHODS = new Set([
  'item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
  'item/tool/requestUserInput', 'item/tool/call',
]);
const CLAUDE_TYPES = new Set([
  'system', 'assistant', 'user', 'stream_event', 'result', 'tool_use_summary',
  'tool_progress', 'rate_limit_event', 'x-cindy-context-usage',
]);

/** Provider event replay only: no Solo Session, transport, persistence, or host IO. */
export function createTeamEngineAdapter(options: {
  onDiagnostic?: (diagnostic: TeamEngineDiagnostic) => void;
} = {}): TeamEngineAdapter {
  const runs = new Map<string, Run>();
  const executions = new Map<string, Execution>();
  let disposed = false;
  const key = (id: TeamRunIdentity) => JSON.stringify([id.generation, id.run_id]);
  const diagnose = (code: TeamEngineDiagnostic['code']) => {
    options.onDiagnostic?.({ code, message: DIAGNOSTICS[code] });
  };
  // Provider log arguments can contain raw SDK envelopes and credentials.
  const log = { debug() {}, info() {}, warn() {} };
  const collect = (run: Run, fn: (queue: AsyncQueue<AgentEvent>) => void): AgentEvent[] => {
    const events: AgentEvent[] = [];
    const queue: AsyncQueue<AgentEvent> = {
      push(event) {
        if (event.type === 'done') run.done = true;
        events.push(event);
        return true;
      },
      end() {}, clear() { events.length = 0; },
      get pending() { return events.length; },
      async *[Symbol.asyncIterator]() { yield* events; },
    };
    try { fn(queue); } catch { diagnose('translation_failed'); }
    return events;
  };
  const find = (id: TeamRunIdentity) => {
    const run = runs.get(key(id));
    if (!run || run.finished || disposed) { diagnose('unknown_run'); return undefined; }
    return run;
  };
  const completeCodex = (
    run: Run, queue: AsyncQueue<AgentEvent>,
    turn: { id: string; status: string; durationMs?: number; error?: { message?: string } | null },
    threadId: string,
  ) => {
    if (run.providerTurns.has(turn.id)) return;
    run.providerTurns.add(turn.id);
    const usage = captureCodexDoneUsage(run.tracker, run.codex.rt, turn);
    const failure = finishCodexSamplingTurn(run.codex.rt, threadId, turn.id, turn.status, turn.error);
    run.tracker.endTurn({ inputTokens: run.tracker.snapshot().contextTokens ?? 0, outputTokens: 0 });
    if (turn.status === 'failed' || turn.error?.message) {
      translateErrorNotification({
        threadId, turnId: turn.id, willRetry: false,
        error: { message: turn.error?.message ?? '任务执行失败（模型未返回错误详情）。' },
      }, queue, run.codex);
    }
    queue.push({ type: 'status', data: { status: 'Done', isRunning: false, ...run.tracker.snapshot() }, source: 'codex' });
    queue.push({ type: 'done', data: {
      type: 'codex/event/task_complete', cancelled: turn.status === 'interrupted', usage,
      descendantUsage: run.execution.cards.drainUsage(),
      ...(failure ? { assistantAttemptFailure: failure } : {}), raw: turn,
    }, source: 'codex' });
  };

  return {
    start(input) {
      if (disposed) return [];
      const existing = runs.get(key(input));
      if (existing) return [];
      const executionKey = JSON.stringify([input.engine, input.generation]);
      let execution = input.freshExecution === false ? executions.get(executionKey) : undefined;
      if (!execution) {
        const previous = executions.get(executionKey);
        if (previous) {
          resetCodexGenerationTiming(previous.codex);
          resetClaudeGenerationTiming(previous.claude.generation);
        }
        execution = { tracker: new UsageTracker(), claude: newRuntimeState(),
          codex: newCodexRuntimeState(), cursors: new Map(), cards: createSubagentLiveCardTracker(),
          childTasks: new Map(), childParents: new Map() };
        executions.set(executionKey, execution);
      }
      const tracker = execution.tracker;
      if (input.contextWindow) tracker.setContextWindow(input.contextWindow);
      const rt = execution.claude;
      const turn = newClaudeTurnState();
      beginClaudeConversationTurn(turn, rt, tracker);
      const codexRt = execution.codex;
      beginCodexConversationTurn(codexRt);
      const run: Run = {
        input: { ...input }, execution, tracker,
        claude: {
          rt, turn, tracker, log,
          getModel: () => input.model ?? '', getModelContextWindow: () => input.contextWindow,
          getEffort: () => '', getPermissionMode: () => '', onSessionId() {},
          getSdkSessionId: () => undefined, getLogTitle: () => undefined,
          modelUsageCumulativeStartsAtZero: () => input.freshExecution !== false,
        },
        codex: { rt: codexRt, log }, pending: new Map(), providerTurns: new Set(), handledCollabTerminals: new Set(),
        statusText: 'Running', done: false, finished: false, cwd: '', diff: createCodexTurnDiffProjector(),
        childTerminals: new Set(), childRuntimes: new Map(),
      };
      runs.set(key(input), run);
      return [{ type: 'status', source: input.engine === 'claude' ? 'claude-code' : 'codex',
        data: { status: 'Running', isRunning: true, ...tracker.snapshot() } }];
    },
    accept(input) {
      const run = find(input);
      if (!run) return [];
      if (input.engine !== run.input.engine) { diagnose('invalid_event'); return []; }
      const event = record(input.event);
      if (!event) { diagnose('invalid_event'); return []; }
      return collect(run, queue => {
        if (input.engine === 'claude') {
          if (input.direction !== 'inbound' || !CLAUDE_TYPES.has(event.type as string)) {
            diagnose('ignored_event'); return;
          }
          if (run.done) return;
          translateSdkMessage(event, queue, run.claude);
          return;
        }
        const method = event.method;
        const id = event.id;
        if (typeof method === 'string' && rpcId(id)) {
          const allowed = input.direction === 'outbound' ? CLIENT_METHODS : SERVER_METHODS;
          // Reused ids invalidate prior correlations, including disallowed requests.
          const requestKey = JSON.stringify([input.direction, id]);
          run.pending.delete(requestKey);
          if (allowed.has(method)) run.pending.set(requestKey, { method, direction: input.direction });
          else diagnose('ignored_event');
          return;
        }
        if (rpcId(id) && method === undefined) {
          const requestKey = JSON.stringify([input.direction === 'inbound' ? 'outbound' : 'inbound', id]);
          const pending = run.pending.get(requestKey);
          if (!pending) { diagnose('ignored_event'); return; }
          run.pending.delete(requestKey);
          if (input.direction !== 'inbound') return;
          const error = record(event.error);
          if (error) {
            // 节点可在同一轮解除归档后重试 resume；最终失败由 team_run_finished 显示一次。
            if (pending.method === 'thread/resume') return;
            translateErrorNotification({ threadId: '', turnId: run.activeTurn ?? '',
              willRetry: false, error: { message: typeof error.message === 'string' ? error.message : 'Conversation request failed.' },
            }, queue, run.codex);
            return;
          }
          const result = record(event.result);
          if (pending.method === 'thread/start' || pending.method === 'thread/resume') {
            const thread = record(result?.thread);
            if (typeof thread?.id === 'string') run.rootThread = thread.id;
            if (typeof result?.cwd === 'string') run.cwd = result.cwd;
          }
          if (pending.method === 'turn/start') {
            const turn = record(result?.turn);
            if (typeof turn?.id === 'string') run.activeTurn = turn.id;
          }
          return;
        }
        if (input.direction !== 'inbound' || typeof method !== 'string') {
          diagnose('ignored_event'); return;
        }
        const params = record(event.params);
        if (!params) { diagnose('invalid_event'); return; }
        const emitCard = (update: SubagentLiveCardUpdate | null) => {
          if (update) queue.push({ type: 'agent_task_update', source: 'codex', data: {
            provider: 'codex', taskId: update.taskId, parentToolUseId: update.taskId,
            status: update.status, subagentObservation: {
              kind: update.status === 'running' ? 'progress' : 'terminal',
              logicalSubagentId: update.taskId, parentToolUseId: update.taskId,
            },
            ...(update.agentPath ? { title: update.agentPath } : {}),
            ...(update.agentName !== undefined ? { agentName: update.agentName } : {}),
            ...(update.model !== undefined ? { model: update.model } : {}),
            ...(update.lastToolName ? { lastToolName: update.lastToolName } : {}),
            usage: { ...(update.totalTokens > 0 ? { totalTokens: update.totalTokens } : {}),
              ...(update.toolUses > 0 ? { toolUses: update.toolUses } : {}), durationMs: update.durationMs },
          } });
        };
        const thread = record(params.thread);
        const source = record(thread?.source);
        const spawn = record(record(source?.subAgent)?.thread_spawn);
        if (method === 'thread/started' && typeof thread?.id === 'string') {
          const parentThreadId = typeof thread.parentThreadId === 'string' ? thread.parentThreadId : spawn?.parent_thread_id;
          if (typeof parentThreadId === 'string') {
            run.execution.childParents.set(thread.id, parentThreadId);
            emitCard(run.execution.cards.noteDescendantThread(thread.id, parentThreadId, run.input.model));
          } else if (!run.rootThread) run.rootThread = thread.id;
          if (typeof thread.cwd === 'string' && thread.id === run.rootThread) run.cwd = thread.cwd;
        }
        const threadId = typeof params.threadId === 'string' ? params.threadId
          : typeof thread?.id === 'string' ? thread.id : undefined;
        const item = record(params.item);
        const isChild = !!threadId && (run.execution.childTasks.has(threadId) || run.execution.childParents.has(threadId));
        const eventTurnId = typeof params.turnId === 'string' ? params.turnId
          : typeof record(params.turn)?.id === 'string' ? record(params.turn)!.id as string : undefined;
        const terminalKey = method === 'item/completed' ? collabTerminalItemKey(eventTurnId, item) : undefined;
        if (terminalKey && run.handledCollabTerminals.has(terminalKey)) return;
        const stale = !isChild && method !== 'turn/started' && shouldIgnoreCodexTurnEvent(eventTurnId, {
          currentTurnId: run.activeTurn, completedTurnIds: run.providerTurns,
        });
        const lateCollab = stale && !!eventTurnId && allowLateCodexCollabTerminal(terminalKey, eventTurnId, run.providerTurns);
        if (stale && !lateCollab) return;
        if (method === 'item/started' || method === 'item/updated' || method === 'item/completed') {
          const registration = readCodexSubagentSpawnRegistration(item);
          if (registration) for (const child of registration.childThreadIds) {
            if (isChild && threadId) {
              run.execution.childParents.set(child, threadId);
              emitCard(run.execution.cards.noteDescendantThread(child, threadId,
                registration.model, registration.failed === true, true));
            } else run.execution.childTasks.set(child, registration.taskId);
          }
        }
        if (isChild && threadId) {
          emitCard(run.execution.cards.handleDescendantNotification(threadId, method, params));
          if (method === 'turn/completed') {
            const childTurn = record(params.turn);
            if (typeof childTurn?.id === 'string') run.childTerminals.add(JSON.stringify([threadId, childTurn.id]));
          }
          if (method === 'turn/diff/updated' && typeof params.diff === 'string' && typeof params.turnId === 'string' &&
            !run.done && !run.childTerminals.has(JSON.stringify([threadId, params.turnId]))) {
            queue.push(run.diff.project(threadId, run.activeTurn ?? params.turnId, params.diff, run.cwd,
              params.cindyOmitted === 'oversized' ? 'oversized' : undefined));
          }
          if (method === 'error') {
            if (params.willRetry !== true && typeof params.turnId === 'string')
              run.childTerminals.add(JSON.stringify([threadId, params.turnId]));
            return;
          }
          // Child usage/lifecycle only updates its card; it must never close or charge the root.
          if (method === 'thread/tokenUsage/updated' || method === 'turn/completed' || method === 'turn/started' ||
            method === 'thread/started' || method === 'turn/diff/updated') return;
        }
        let translationContext = run.codex;
        let translationQueue = queue;
        if (isChild && threadId) {
          let childContext = run.childRuntimes.get(threadId);
          if (!childContext) {
            childContext = { rt: newCodexRuntimeState(), log };
            run.childRuntimes.set(threadId, childContext);
          }
          translationContext = childContext;
          let parentId = threadId;
          const visited = new Set<string>();
          while (!run.execution.childTasks.has(parentId) && run.execution.childParents.has(parentId) && !visited.has(parentId)) {
            visited.add(parentId);
            parentId = run.execution.childParents.get(parentId)!;
          }
          const taskId = run.execution.childTasks.get(parentId) ?? threadId;
          translationQueue = { ...queue, push(event) {
            return queue.push({ ...event, agentMeta: { ...event.agentMeta, parentUuid: taskId } });
          } };
        }
        if (lateCollab) {
          const target = translationQueue;
          translationQueue = { ...target, push(event) {
            return target.push({ ...event, turnScope: 'background', backgroundTurnStartedAt: 0 });
          } };
          // Its tool timing belongs to the terminal turn, never the new root clock.
          translationContext = { rt: newCodexRuntimeState(), log };
        }
        // Typed translators validate provider-specific item contents. The full frame
        // remains intact; this boundary only narrows the method and envelope.
        const call = <F extends (...args: never[]) => unknown>(fn: F, context = true) => {
          const invoke = fn as unknown as (...args: unknown[]) => unknown;
          invoke(params, translationQueue, ...(context ? [translationContext] : []));
        };
        switch (method) {
          case 'thread/started': {
            const thread = record(params.thread);
            if (typeof thread?.id === 'string') queue.push({ type: 'session_id', data: { sessionId: thread.id }, source: 'codex' });
            return;
          }
          case 'turn/started': {
            const turn = record(params.turn);
            if (typeof turn?.id !== 'string' || run.providerTurns.has(turn.id)) return;
            if (run.activeTurn !== turn.id) {
              beginCodexConversationTurn(run.codex.rt);
              run.diff.clear();
            }
            run.activeTurn = turn.id;
            run.done = false;
            run.statusText = 'Running';
            beginCodexGenerationTurn(run.codex.rt, turn.id);
            return;
          }
          case 'thread/tokenUsage/updated': {
            if (run.done) return;
            const usage = record(params.tokenUsage);
            const window = run.input.contextWindow ?? usage?.modelContextWindow;
            if (typeof window === 'number') run.tracker.setContextWindow(window);
            ingestCodexUsage(params as unknown as Parameters<typeof ingestCodexUsage>[0], run.tracker,
              run.codex.rt, run.execution.cursors, input.generation, run.input.model, 'standard');
            queue.push({ type: 'status', data: { status: run.statusText, isRunning: true, ...run.tracker.snapshot() }, source: 'codex' });
            return;
          }
          case 'turn/completed': {
            const turn = record(params.turn);
            if (typeof turn?.id !== 'string' || typeof turn.status !== 'string') { diagnose('invalid_event'); return; }
            completeCodex(run, queue, turn as { id: string; status: string }, typeof params.threadId === 'string' ? params.threadId : '');
            return;
          }
          case 'account/rateLimits/updated': call(translateAccountRateLimitsUpdated); return;
          case 'turn/diff/updated':
            if (!run.done && typeof params.diff === 'string' && typeof params.turnId === 'string')
              queue.push(run.diff.project(threadId ?? '', params.turnId, params.diff, run.cwd,
                params.cindyOmitted === 'oversized' ? 'oversized' : undefined));
            return;
          default: if (run.done && !lateCollab && !isChild) return;
        }
        switch (method) {
          case 'item/started': case 'item/updated': case 'item/completed': {
            // Same status wording as Solo: the item kind names the stage, and a finished
            // item falls back to Generating... until the next one starts or the turn ends.
            const foreground = !isChild && !lateCollab && !run.done;
            const pushStatus = (text: string | null) => {
              if (!text) return;
              run.statusText = text;
              queue.push({ type: 'status', data: { status: text, isRunning: true, ...run.tracker.snapshot() }, source: 'codex' });
            };
            if (foreground && method === 'item/started') pushStatus(statusTextForItem(record(params.item) ?? {}));
            try {
              translateItemNotification(method.slice(5) as 'started' | 'updated' | 'completed',
                params as unknown as Parameters<typeof translateItemNotification>[1], translationQueue, translationContext);
            } finally {
              if (lateCollab) resetCodexGenerationTiming(translationContext.rt);
            }
            if (terminalKey) run.handledCollabTerminals.add(terminalKey);
            if (!isChild) {
              const update = run.execution.cards.noteSpawnItem(params.item, run.input.model, method.slice(5) as 'started' | 'updated' | 'completed');
              if (lateCollab && update) translationQueue.push({ type: 'agent_task_update', source: 'codex', data: {
                provider: 'codex', taskId: update.taskId, parentToolUseId: update.taskId, status: update.status,
                usage: { totalTokens: update.totalTokens, toolUses: update.toolUses, durationMs: update.durationMs },
              } });
              else emitCard(update);
            }
            if (foreground && method === 'item/completed') pushStatus('Generating...');
            return;
          }
          case 'item/agentMessage/delta': call(translateAgentMessageDelta); return;
          case 'item/reasoning/summaryTextDelta': call(translateReasoningSummaryTextDelta); return;
          case 'item/reasoning/summaryPartAdded': call(translateReasoningSummaryPartAdded); return;
          case 'item/reasoning/textDelta': call(translateReasoningTextDelta); return;
          case 'turn/plan/updated': call(translatePlanUpdatedNotification, false); return;
          case 'error': call(translateErrorNotification); return;
          default: diagnose('ignored_event');
        }
      });
    },
    finish(input) {
      const run = find(input);
      if (!run) return [];
      const events = collect(run, queue => {
        if (run.done) return;
        if (run.input.engine === 'codex') {
          completeCodex(run, queue, { id: run.activeTurn ?? input.run_id,
            status: input.status === 'cancelled' ? 'interrupted' : input.status,
            ...(input.error ? { error: { message: input.error } } : {}),
          }, '');
        } else {
          const usage = run.tracker.getTurnUsage();
          const segments = run.tracker.getTurnUsageSegments();
          if (input.status === 'failed') queue.push({ type: 'error', source: 'claude-code',
            data: { message: redactSensitiveText(input.error ?? 'Team run failed.'), isTerminal: true } });
          const snapshot = run.tracker.endTurn();
          finalizeClaudeTurn(queue, run.claude,
            { status: 'Done', isRunning: false, ...snapshot },
            { cancelled: input.status === 'cancelled',
              usageSegments: segments, usageSegmentsComplete: false,
              usage: {
                input_tokens: usage.input, output_tokens: usage.output,
                cache_read_input_tokens: usage.cacheRead,
                cache_creation_input_tokens: usage.cacheCreate,
              },
            },
          );
        }
      });
      run.finished = true;
      run.pending.clear();
      resetCodexGenerationTiming(run.codex.rt);
      resetClaudeGenerationTiming(run.claude.rt.generation);
      for (const child of run.childRuntimes.values()) resetCodexGenerationTiming(child.rt);
      return events;
    },
    reset() {
      for (const run of runs.values()) {
        resetCodexGenerationTiming(run.codex.rt);
        resetClaudeGenerationTiming(run.claude.rt.generation);
        for (const child of run.childRuntimes.values()) resetCodexGenerationTiming(child.rt);
      }
      runs.clear(); executions.clear();
    },
    dispose() { this.reset(); disposed = true; },
  };
}
