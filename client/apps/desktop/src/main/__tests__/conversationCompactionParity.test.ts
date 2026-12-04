import { readFileSync } from 'node:fs';
import { snapshotOf } from '../../test/vitest/teamConversationReplay';
import { resolve } from 'node:path';
import { ScriptTarget, createSourceFile, isFunctionDeclaration, transpileModule } from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTeamEngineAdapter, type AgentEvent } from '@cindy/maker-core';
import { createAsyncQueue } from '../../../../../packages/maker-core/src/agents/shared/async-queue.js';
import { UsageTracker } from '../../../../../packages/maker-core/src/agents/shared/usage-tracker.js';
import { beginClaudeConversationTurn, newClaudeTurnState, newRuntimeState, translateSdkMessage } from '../../../../../packages/maker-core/src/agents/claude-code/translator.js';
import { newCodexRuntimeState, statusTextForItem, translateItemNotification } from '../../../../../packages/maker-core/src/agents/codex/translator.js';
import { TeamConversationReplayService, type TeamRawConversationEvent } from '../team/teamConversation.js';
import { MAKER_PUSH } from '../maker-ipc/channels.js';
import { isAwbBackedSession } from '../../shared/awbProfile.js';
import * as persistence from '../messagePersistBroadcaster.js';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from '../device-link/broadcast-tap.js';

// Only durable IO is replaced; the real broadcaster still allocates/flushes text blocks.
vi.mock('../localDb/client/current.js', () => ({ getDbClient: vi.fn(() => ({ drizzle: {} })) }));
vi.mock('../localDb/ipc/messages.js', () => ({
  createMessage: vi.fn(async () => ({})), updateMessageContent: vi.fn(async () => ({})),
  broadcastMessageRow: vi.fn(), broadcastMessageAgentMetaUpdate: vi.fn(async () => true),
  findVisibleToolUseMessageByAliases: vi.fn(async () => null),
  patchMessageAgentMetaWithResult: vi.fn(async () => null), retractPersistedAssistantMessage: vi.fn(async () => true),
}));
vi.mock('../localDb/subagentRuns.js', () => ({ getSubagentRunDetail: vi.fn(async () => null) }));
vi.mock('../cindy-media/toolProcessMedia.js', () => ({ materializeToolProcessMedia: vi.fn(async () => []) }));
vi.mock('../logger.js', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: () => ({ ownerScopeKey: 'compaction-test' }),
  isDataOwnerBroadcastScopeCurrent: () => true, getSafeDataOwnerPushStamp: () => undefined,
  tapWindowBroadcast: vi.fn(),
}));
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
import { createMessage, updateMessageContent } from '../localDb/ipc/messages.js';

type Raw = Record<string, unknown>;
type Presented = { event: AgentEvent; persistId?: string; resolvedContent?: string };
const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
const source = readFileSync(resolve(__dirname, '../maker-ipc/register.ts'), 'utf8');
const parsed = createSourceFile('register.ts', source, ScriptTarget.Latest, true);
function productionFunction(name: string): string {
  const node = parsed.statements.find(statement => isFunctionDeclaration(statement) && statement.name?.text === name);
  if (!node) throw new Error(`Missing production function ${name}`);
  return node.getText(parsed).replace(/^export /, '');
}

/**
 * Execute the ENTIRE production wiring/redaction/window-broadcast functions, as in
 * makerEventHotPathOrdering.test.ts. No copied switch/pipeline, no fallback globals.
 * This avoids importing register.ts's desktop composition root. Explicit mocks below
 * isolate lifecycle/coordination IO; provider translators and message persistence
 * functions stay real. A newly reached undeclared dependency fails the test.
 */
function soloWire(engine: 'claude' | 'codex') {
  const send = vi.fn();
  const tap = vi.fn();
  const sessionId = `compaction-${engine}`;
  const callbacks: ((event: AgentEvent) => void)[] = [];
  const noop = vi.fn();
  const deps = {
    ...persistence, MAKER_PUSH, log, isAwbBackedSession,
    captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent,
    captureAwbCodexUsageOwner: () => () => true,
    BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send } }] },
    getActiveDataOwnerPushStamp: () => undefined, tapWindowBroadcast: tap,
    wiredSessionsById: new Map(), advanceSessionTurnBoundaryGeneration: noop,
    installDesktopInteractionListener: noop, installInteractionLifecycleObserver: noop,
    makerToDbAgentKind: (kind: string) => kind, createGhostSessionTap: () => ({ handleEvent: noop, dispose: noop }),
    isFencedStaleSessionTerminal: () => false, noteTurnDiffEvent: noop,
    isTurnContinuationBoundaryEvent: () => false, isTerminalTurnErrorEvent: (event: AgentEvent) => event.type === 'error',
    isSubstantiveProgressEvent: (event: AgentEvent) => event.type === 'text',
    autoResumeBookkeeping: { discardReplacementProvenByProviderEvent: noop },
    pendingFailedTurnAssistantPersistId: new Map(), noteSubagentObservationTurnStarted: noop,
    silentStopAutoResumeGuard: { noteTurnStarted: noop }, noteAwbQuotaTurnStarted: noop,
    interruptedTurnAutoResumeGuard: { noteTurnStarted: noop, noteProgress: () => true },
    sessionTurnActivityTracker: { isSessionInTurn: () => true, setSessionInTurn: noop },
    noteClaudeSessionTurnState: noop, turnModelPromiseBySession: new Map([[sessionId, Promise.resolve('model')]]),
    agentInputCoordinatorHolder: null, orcaTeamServiceForEvents: null,
    handleAgentIslandEventAfterBroadcast: noop,
  };
  const js = transpileModule([
    productionFunction('wireSessionToIpc'), productionFunction('redactEventForRenderer'),
    productionFunction('broadcastToAllWindows'),
  ].join('\n'), { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText;
  const wire = new Function(...Object.keys(deps), `${js}; return wireSessionToIpc;`)(...Object.values(deps));
  wire({ id: sessionId, instanceId: 'instance', agentKind: engine === 'claude' ? 'claude-code' : 'codex',
    workDir: 'awb://workspace/test', remoteHostId: 'awb', setTurnLifecycleObserver: noop,
    onEvent: (callback: (event: AgentEvent) => void) => { callbacks.push(callback); return noop; }, onStatusChange: () => noop });
  expect(callbacks).toHaveLength(2);
  return {
    sessionId, send, tap,
    emit(event: AgentEvent) { for (const callback of callbacks) callback(event); },
    output: () => send.mock.calls.filter(([channel]) => channel === MAKER_PUSH.EVENT).map(([, value]) => value as Presented),
  };
}

// Protocol-shape fixtures, not post-translator AgentEvents. SDK status:null is the
// real end-of-compaction signal; Solo intentionally emits nothing for it. SDK public
// compact_metadata contains trigger/pre_tokens (post/duration are absent).
function claudeFixture(trigger: 'auto' | 'manual'): Raw[] {
  return [
    { type: 'system', subtype: 'status', status: 'compacting', uuid: `${trigger}-start`, session_id: 'sdk-session' },
    { type: 'system', subtype: 'compact_boundary', uuid: `${trigger}-boundary`, session_id: 'sdk-session',
      compact_metadata: { trigger, pre_tokens: 190000 } },
    { type: 'system', subtype: 'status', status: null, uuid: `${trigger}-end`, session_id: 'sdk-session' },
    { type: 'assistant', uuid: `${trigger}-reply`, session_id: 'sdk-session', parent_tool_use_id: null,
      message: { id: `${trigger}-message`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: '压缩后继续回复' }], stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 1000, output_tokens: 10 } } },
  ];
}
const codexFixture: Raw[] = [
  { method: 'item/started', params: { threadId: 'thread', turnId: 'turn', item: { type: 'contextCompaction', id: 'codex-compact' } } },
  { method: 'item/completed', params: { threadId: 'thread', turnId: 'turn', item: { type: 'contextCompaction', id: 'codex-compact' } } },
  { method: 'item/completed', params: { threadId: 'thread', turnId: 'turn',
    item: { type: 'agentMessage', id: 'codex-reply', text: '压缩后继续回复', phase: 'final_answer' } } },
];

async function soloTranslate(engine: 'claude' | 'codex', raw: Raw[]): Promise<AgentEvent[][]> {
  const tracker = new UsageTracker();
  const rt = newRuntimeState();
  const turn = newClaudeTurnState();
  beginClaudeConversationTurn(turn, rt, tracker);
  const claude = { rt, turn, tracker, log, getModel: () => 'claude-sonnet-4-5', getEffort: () => '',
    getPermissionMode: () => '', onSessionId() {}, getSdkSessionId: () => undefined, getLogTitle: () => undefined };
  const codex = { rt: newCodexRuntimeState(), log };
  // A separate production queue per raw frame preserves observed empty start/end emissions.
  const batches: AgentEvent[][] = [];
  for (const event of raw) {
    const frame = createAsyncQueue<AgentEvent>();
    if (engine === 'claude') translateSdkMessage(event, frame, claude);
    else {
      // Production Solo (agents/codex/index.ts) pushes the item status chip on item/started and falls back to Generating... on item/completed.
      const item = (event.params as { item: { type?: string } }).item;
      if (event.method === 'item/started') {
        const text = statusTextForItem(item);
        if (text) frame.push({ type: 'status', data: { status: text, isRunning: true, ...tracker.snapshot() }, source: 'codex' } as AgentEvent);
      }
      translateItemNotification(event.method === 'item/started' ? 'started' : 'completed', event.params as never, frame, codex);
      if (event.method === 'item/completed') frame.push({ type: 'status', data: { status: 'Generating...', isRunning: true, ...tracker.snapshot() }, source: 'codex' } as AgentEvent);
    }
    frame.end();
    const batch: AgentEvent[] = [];
    for await (const translated of frame) batch.push(translated);
    batches.push(batch);
  }
  return batches;
}

function normalize(values: Presented[]) {
  const ids = new Map<string, number>();
  return values.map(({ event, persistId, resolvedContent }) => {
    const data = { ...event.data as Raw };
    // Team owns blockId; Solo carries the same message identity on the wire envelope.
    if ('blockId' in data) { expect(data.blockId).toBe(persistId); delete data.blockId; }
    delete data.durationMs; delete data.generationDurationMs; delete data.tokensPerSecond;
    if (persistId && !ids.has(persistId)) ids.set(persistId, ids.size);
    return { type: event.type, source: event.source, data, id: persistId ? ids.get(persistId) : undefined, resolvedContent };
  });
}

const services: TeamConversationReplayService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) service.dispose();
  await persistence.drainPersistQueue();
  for (const engine of ['claude', 'codex']) persistence.clearSessionPersistState(`compaction-${engine}`);
  vi.clearAllMocks();
});

describe('D1956 raw compaction → Solo production wire and Team production replay', () => {
  it.each([
    { name: 'Claude automatic compaction', engine: 'claude' as const, trigger: 'auto', raw: claudeFixture('auto') },
    { name: 'Claude manual compaction', engine: 'claude' as const, trigger: 'manual', raw: claudeFixture('manual') },
    { name: 'Codex native contextCompaction then text', engine: 'codex' as const, trigger: 'auto', raw: codexFixture },
  ])('$name preserves status/boundary/text order and deduplicates cold replay pages', async ({ engine, trigger, raw }) => {
    const solo = soloWire(engine);
    const batches = await soloTranslate(engine, raw);
    if (engine === 'claude') {
      expect(batches[0].map(event => event.type)).toEqual(['status']);
      expect(batches[2]).toEqual([]); // status:null must not invent a Done/Thinking status.
    } else expect(batches[0].map(event => event.type)).toEqual(['status']); // Solo chip: Compacting... on item/started.
    for (let index = 0; index < batches.length; index++) {
      for (const event of batches[index]) solo.emit(event);
      if (index === 1) {
        await persistence.drainPersistQueue();
        expect(createMessage).not.toHaveBeenCalled();
        expect(updateMessageContent).not.toHaveBeenCalled();
      }
    }
    await persistence.drainPersistQueue();
    const live = solo.output();
    expect(live.map(value => value.event.type)).toEqual(engine === 'claude'
      ? ['status', 'compact_boundary', 'text'] : ['status', 'compact_boundary', 'status', 'text', 'status']);
    const boundary = live.find(value => value.event.type === 'compact_boundary')!;
    expect(boundary.persistId).toBeUndefined();
    expect(boundary.event.data).toMatchObject({ boundaryId: engine === 'claude' ? `${trigger}-boundary` : 'codex-compact', trigger,
      preTokens: engine === 'claude' ? 190000 : 0, postTokens: 0, durationMs: 0 });
    expect(createMessage).toHaveBeenCalledTimes(1);
    expect(createMessage).toHaveBeenCalledWith(solo.sessionId, expect.objectContaining({
      role: 'assistant', content: '压缩后继续回复', clientId: live.filter(value => value.event.type === 'text').at(-1)!.persistId,
    }), expect.anything());
    expect(solo.tap.mock.calls.filter(([channel]) => channel === MAKER_PUSH.EVENT).map(([, value]) => value)).toEqual(live);

    const rows: TeamRawConversationEvent[] = raw.map((event, index) => ({ event, chat_id: 'compaction', run_id: 'run',
      generation: 'generation', engine, direction: 'inbound', seq: index + 1, run_seq: index + 1,
      created_at: new Date(1000 + index).toISOString() }));
    const diagnostics = vi.fn();
    const create = () => {
      const service = new TeamConversationReplayService({
        createAdapter: () => createTeamEngineAdapter({ onDiagnostic: diagnostics }), getScope: () => 'account',
        // Deliberate overlapping pages: ReplayService itself must ignore consumed seqs.
        fetchPage: async () => ({ events: rows, next_cursor: rows.length, high_watermark: rows.length, generation: 'generation', revision: 1 }),
      });
      services.push(service); return service;
    };
    const replay = create();
    const first = snapshotOf(await replay.replay({ chatId: 'compaction' }));
    // Adapter.start owns Team run startup; compare the raw compaction window after it.
    expect(first.events[0].event).toMatchObject({ type: 'status', data: { status: 'Running', isRunning: true } });
    expect(normalize(first.events.slice(1))).toEqual(normalize(live));
    expect(first.events.filter(value => value.event.type === 'compact_boundary')).toHaveLength(1);
    expect(await replay.replay({ chatId: 'compaction', afterSeq: first.next_cursor })).toMatchObject({ unchanged: true, next_cursor: first.next_cursor });
    expect(normalize(snapshotOf(await replay.replay({ chatId: 'compaction' })).events)).toEqual(normalize(first.events));
    const cold = snapshotOf(await create().replay({ chatId: 'compaction', reset: true }));
    expect(normalize(cold.events)).toEqual(normalize(first.events));
    expect(new Set(cold.events.map(value => `${value.seq}:${value.eventIndex}`)).size).toBe(cold.events.length);
    expect(diagnostics).not.toHaveBeenCalled();
    // Team projection is read-only; neither initial nor cold replay writes Solo rows.
    expect(createMessage).toHaveBeenCalledTimes(1);
  });
});
