import type { AgentEvent, createTeamEngineAdapter } from '@cindy/maker-core';
import type { NativeToolMedia, ProcessMediaRef } from '@cindy/maker-shared/tool-process-media';
import { createToolResultProjectionState, flushPendingToolResults, generatedImageMedia, mergeToolProcessMedia, projectToolResult, projectToolProcessMedia, type ToolResultProjection, type ToolResultProjectionState } from '../../shared/conversationProjection.js';
import { projectGeneratedImageDelivery } from '../cindy-media/generatedImageDelivery.js';
import { detailTurnChangeSet, projectTurnChangeSet } from '../turn-change-set/projection.js';
import type { TurnChangeSetDetail, TurnChangeIncompleteReason } from '../../shared/turnChangeSet.js';
import { compactStreamDeltas, type TeamConversationAnchor, type TeamConversationEvent, type TeamConversationMedia, type TeamConversationReplayInput, type TeamConversationReplayResult, type TeamConversationReplaySnapshot } from '../../shared/teamConversation.js';

/** CP 私有聊天流的原始事件；只能由 main 的受控 HTTP / SSE 入口提供。 */
export interface TeamRawConversationEvent {
  chat_id: string;
  run_id: string;
  engine: 'claude' | 'codex';
  seq: number;
  run_seq: number;
  generation: string;
  direction: 'inbound' | 'outbound';
  event: Record<string, unknown>;
  created_at: string;
}

export interface TeamRawConversationPage {
  events: TeamRawConversationEvent[];
  next_cursor: number;
  high_watermark: number;
  generation: string;
  revision: number;
}

type Adapter = ReturnType<typeof createTeamEngineAdapter>;
interface CodexAnchorState {
  rootThreadId?: string;
  pendingThreads: Map<string | number, string>;
  children: Set<string>;
  completedTurnId?: string;
  userSeq?: number;
}

interface ChatState {
  adapter: Adapter;
  cursor: number;
  generation: string;
  revision: number;
  highWatermark: number;
  events: TeamConversationEvent[];
  anchors: TeamConversationAnchor[];
  media: TeamConversationMedia[];
  runAnchors: Map<string, TeamConversationAnchor>;
  codexAnchors: Map<string, CodexAnchorState>;
  visibleRuns: Map<string, number>;
  branchRevision: number;
  resetSeq: number;
  runs: Set<string>;
  runSeqs: Map<string, number>;
  results: Map<string, ToolResultProjectionState>;
  resultMedia: Map<string, ProcessMediaRef[]>;
  knownTools: Map<string, Set<string>>;
  toolNames: Map<string, string>;
  nativeTurnIds: Map<string, string>;
  textBlocks: Map<string, string>;
  turnChangeSets: Map<string, { seq: number; detail: TurnChangeSetDetail }>;
  turnChangeStates: Map<string, { seq: number; recordId: string; digest: string; workspaceState: 'applied' | 'undone'; isReversible: boolean; incompleteReasons: TurnChangeIncompleteReason[] }>;
  userAnchors: Map<string, TeamConversationAnchor>;
  nativeSnapshots: Map<string, TeamConversationAnchor['fileSnapshot']>;
  epoch: number;
  queue: Promise<unknown>;
  hydrated: boolean;
  needsSync: boolean;
  syncVersion: number;
  pendingLive: number;
  /** 还没收到 team_run_finished 的 run；有就说明这个对话还在跑，LRU 不回收 */
  activeRuns: Set<string>;
  /** 最近一次读取投影的时间，用于 LRU 排序 */
  lastAccess: number;
  /** 上次回放返回的快照（数组已切片，可安全复用）；没有变化时直接返回它 */
  lastSnapshot?: TeamConversationReplaySnapshot;
  /** consume 之后投影有变化；false 时回放可以走「没有变化」快路径 */
  dirty: boolean;
  /** 仅合并当前在途的媒体对账，不把成功鉴权缓存到下一批读取。 */
  mediaSync?: { epoch: number; version: number; work: Promise<void> };
}

/** 每个对话的投影最多留 20 份（照 Solo makerChatStore 的 LRU）；更久没被打开的回收，重建时再走一次 HTTP */
export const MAX_CACHED_TEAM_CHATS = 20;
/** 近期读取过的投影保留一个宽限期，正在挂载的投影按订阅保留。 */
export const TEAM_CHAT_ACTIVE_MS = 15_000;

/**
 * `events` 按 seq 单调递增（同 seq 可有多个展示事件）。二分找第一个 seq > after 的位置，
 * 不再对整串历史 filter（长对话每次增量回放都 O(N)）。
 */
export function firstEventAfterSeq(events: readonly Pick<TeamConversationEvent, 'seq'>[], after: number): number {
  let low = 0;
  let high = events.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (events[middle].seq <= after) low = middle + 1;
    else high = middle;
  }
  return low;
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const sequence = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;

/** 不接受附加 SDK 输入字段，避免把回放 IPC 变成任意事件注入入口。 */
export function parseTeamConversationReplayInput(value: unknown): TeamConversationReplayInput {
  if (!record(value) || Object.keys(value).some(key => !['chatId', 'afterSeq', 'reset'].includes(key)) ||
      typeof value.chatId !== 'string' || !/^[\w-]{1,128}$/.test(value.chatId) ||
      (value.afterSeq !== undefined && !sequence(value.afterSeq)) ||
      (value.reset !== undefined && typeof value.reset !== 'boolean')) {
    throw new Error('Invalid Team conversation replay input');
  }
  return value as unknown as TeamConversationReplayInput;
}

/** 每个聊天独占 translator 状态；窗口只读取缓存，绝不创建 Maker / Session 或写本地库。 */
export class TeamConversationReplayService {
  private readonly chats = new Map<string, ChatState>();
  private readonly mounted = new Map<string, number>();
  private scope = '';
  constructor(private readonly deps: {
    createAdapter: () => Adapter;
    fetchPage: (chatId: string, afterSeq: number) => Promise<TeamRawConversationPage>;
    /** 包含账号和端点，不包含会随续期轮换的访问票。 */
    getScope: () => string;
    preferCache?: boolean;
    clearMedia?: (chatId?: string) => void;
    resolveMedia?: (chatId: string, runId: string, items: NativeToolMedia[], mappings: readonly TeamConversationMedia[]) => Promise<ProcessMediaRef[]>;
  }) {}

  retain(chatId: string): () => void {
    this.mounted.set(chatId, (this.mounted.get(chatId) ?? 0) + 1);
    return () => {
      const count = this.mounted.get(chatId) ?? 0;
      if (count <= 1) this.mounted.delete(chatId);
      else this.mounted.set(chatId, count - 1);
    };
  }

  dispose(): void {
    for (const chat of this.chats.values()) chat.adapter.dispose();
    this.chats.clear();
    this.deps.clearMedia?.();
  }

  /** main-only: mappings are not authority; every batch reconciles CP access, including inline bytes. */
  async readMediaFile<T>(input: { chatId: string; path: string }, read: (path: string) => Promise<T>): Promise<T> {
    const { scope, state } = this.getChat(input.chatId);
    let flight = state.mediaSync;
    if (!flight || flight.epoch !== state.epoch || flight.version !== state.syncVersion) {
      const work = state.queue.then(async () => {
        this.assertScope(scope, input.chatId, state);
        try {
          // No preferCache here: inline reads have no file-access ticket of their own.
          await this.synchronize(input.chatId, state, scope, !state.generation,
            () => { if (flight) flight.epoch = state.epoch; });
          this.assertScope(scope, input.chatId, state);
        } catch (error) {
          if (scope === this.deps.getScope() && this.chats.get(input.chatId) === state) {
            this.deps.clearMedia?.(input.chatId);
            this.clear(state);
          }
          throw error;
        }
      });
      flight = { epoch: state.epoch, version: state.syncVersion, work };
      state.mediaSync = flight;
      state.queue = work.catch(() => undefined);
      const current = flight;
      // Remove on settlement, not a timeout: the next request must authorize again.
      void work.then(() => { if (state.mediaSync === current) state.mediaSync = undefined; },
        () => { if (state.mediaSync === current) state.mediaSync = undefined; });
    }
    await flight.work;
    this.assertScope(scope, input.chatId, state);
    if (flight.epoch !== state.epoch || flight.version !== state.syncVersion || !state.hydrated) {
      throw new Error('Team conversation changed during media reconciliation');
    }
    const { epoch, generation, branchRevision, syncVersion } = state;
    let target = input.path;
    for (let index = state.media.length - 1; index >= 0; index--) {
      const media = state.media[index];
      if (media.sourcePath === input.path || media.path === input.path) { target = media.path || input.path; break; }
    }
    const result = await read(target);
    this.assertScope(scope, input.chatId, state);
    if (state.epoch !== epoch || state.generation !== generation || state.branchRevision !== branchRevision || state.syncVersion !== syncVersion) {
      throw new Error('Team conversation changed during media read');
    }
    return result;
  }

  private getChat(chatId: string): { scope: string; state: ChatState } {
    const scope = this.deps.getScope();
    if (!scope) throw new Error('Team conversation requires a signed-in account');
    if (scope !== this.scope) { this.dispose(); this.scope = scope; }
    let chat = this.chats.get(chatId);
    if (!chat) {
      chat = { adapter: this.deps.createAdapter(), cursor: 0, generation: '', revision: 0, highWatermark: 0,
        events: [], anchors: [], media: [], runAnchors: new Map(), codexAnchors: new Map(), visibleRuns: new Map(), branchRevision: 0, resetSeq: 0, runs: new Set(), runSeqs: new Map(), results: new Map(), resultMedia: new Map(), knownTools: new Map(), toolNames: new Map(), nativeTurnIds: new Map(), textBlocks: new Map(), turnChangeSets: new Map(), turnChangeStates: new Map(), userAnchors: new Map(), nativeSnapshots: new Map(), epoch: 0, queue: Promise.resolve(), hydrated: false, needsSync: true, syncVersion: 0, pendingLive: 0, activeRuns: new Set(), lastAccess: 0, dirty: true };
      this.chats.set(chatId, chat);
    }
    // 打开 / 对账都算一次访问；顺带把超出上限、久未打开且不在跑的投影 LRU 回收
    this.touch(chatId);
    this.evict(chatId);
    return { scope, state: chat };
  }

  /** main-only hint: a caught-up caller still performs HTTP reconciliation. */
  replay(input: TeamConversationReplayInput, options: { preferCache?: boolean } = {}): Promise<TeamConversationReplayResult> {
    let context: { scope: string; state: ChatState };
    try { context = this.getChat(input.chatId); }
    catch (error) { return Promise.reject(error); }
    const { scope, state } = context;
    const requestedEpoch = state.epoch;
    const work = state.queue.then(async () => {
      this.assertScope(scope, input.chatId, state);
      const after = input.afterSeq ?? 0;
      const branchRevision = state.branchRevision;
      let reset = !state.generation || after > state.cursor || (input.reset === true && requestedEpoch === state.epoch);
      let replaced = requestedEpoch !== state.epoch;
      try {
        const cached = (options.preferCache ?? this.deps.preferCache) === true && !reset && state.hydrated && !state.needsSync && after > 0 && after < state.cursor;
        if (!cached) {
          if (await this.synchronize(input.chatId, state, scope, reset)) { reset = true; replaced = true; }
        }
        this.assertScope(scope, input.chatId, state);
        // 多窗口同时要求 reset 时，后到的窗口仍取完整快照，但不会再次喂入同一批事件。
        if (reset) state.resetSeq = state.cursor;
        reset ||= input.reset === true || after === 0 || replaced || after < state.resetSeq || branchRevision !== state.branchRevision;
        // 请求方已追到当前游标、投影也没动：只回游标和版本，渲染端据此跳过 setSnapshot。
        // 快照按对话共用、不分窗口，落后的窗口（after < cursor）必须拿到增量
        if (!reset && after >= state.cursor && !state.dirty && state.lastSnapshot) {
          const { next_cursor, high_watermark, generation, revision } = state.lastSnapshot;
          return { unchanged: true as const, next_cursor, high_watermark, generation, revision };
        }
        const snapshot: TeamConversationReplaySnapshot = {
          // 增量只切出新 seq 的那一小段（二分定位）；完整快照把流式增量压实
          events: reset ? compactStreamDeltas(state.events) : state.events.slice(firstEventAfterSeq(state.events, after)),
          anchors: state.anchors.slice(),
          visibleRunIds: [...state.visibleRuns.keys()], media: state.media.slice(),
          turnChangeSets: [...state.turnChangeSets.values()].map(value => value.detail),
          next_cursor: state.cursor, high_watermark: state.highWatermark, generation: state.generation,
          revision: state.revision, ...(reset ? { reset: true as const } : {}) };
        state.lastSnapshot = snapshot;
        state.dirty = false;
        return snapshot;
      } catch (error) {
        // translator 可能已消费部分页；失败后整份丢弃，重试必须从完整边界开始。
        if (scope === this.deps.getScope() && this.chats.get(input.chatId) === state) this.clear(state);
        throw error;
      }
    });
    state.queue = work.catch(() => undefined);
    return work;
  }

  /** Reconcile the existing projection only; callers decide whether to build a UI snapshot. */
  private async synchronize(chatId: string, state: ChatState, scope: string, reset: boolean, onReset?: () => void): Promise<boolean> {
    if (reset) { this.deps.clearMedia?.(chatId); this.clear(state); onReset?.(); }
    const syncVersion = state.syncVersion;
    const page = await this.deps.fetchPage(chatId, state.cursor);
    this.assertScope(scope, chatId, state);
    this.validatePage(page, chatId);
    let replaced = false;
    if (state.generation && (page.generation !== state.generation || page.revision < state.revision ||
        page.high_watermark < state.cursor || !this.isContiguous(state, page))) {
      replaced = true;
      this.deps.clearMedia?.(chatId);
      this.clear(state);
      onReset?.();
      await this.rebuild(chatId, state, scope);
    } else if (reset) {
      await this.rebuild(chatId, state, scope, page);
    } else {
      await this.consume(state, page, page.high_watermark);
    }
    state.hydrated = true;
    state.needsSync = state.syncVersion !== syncVersion || state.cursor < state.highWatermark;
    // A media-triggered rebuild must also reset any already-mounted, older UI projection.
    if (reset || replaced) state.resetSeq = state.cursor;
    return replaced;
  }

  /** The stream owns raw events; unopened/cold chats never retain them. */
  acceptLive(value: unknown): Promise<void> {
    if (!record(value) || typeof value.chat_id !== 'string') return Promise.resolve();
    const scope = this.deps.getScope();
    if (!scope || scope !== this.scope) return Promise.resolve();
    const state = this.chats.get(value.chat_id);
    if (!state) return Promise.resolve();
    // Bound both cold hydration and slow async media projection. HTTP owns anything dropped here.
    if (!state.hydrated || state.needsSync || state.pendingLive >= 200) {
      state.needsSync = true; state.syncVersion++;
      return Promise.resolve();
    }
    const raw = value as unknown as TeamRawConversationEvent;
    const epoch = state.epoch;
    state.pendingLive++;
    const work = state.queue.then(async () => {
      this.assertScope(scope, raw.chat_id, state);
      if (state.epoch !== epoch || !state.hydrated || state.needsSync) {
        state.needsSync = true; state.syncVersion++;
        return;
      }
      const page: TeamRawConversationPage = { events: [raw], next_cursor: raw.seq, high_watermark: raw.seq,
        generation: raw.generation, revision: state.revision };
      this.validatePage(page, raw.chat_id);
      if (raw.generation !== state.generation) { state.needsSync = true; state.syncVersion++; return; }
      if (raw.seq <= state.cursor) return;
      if (!this.isContiguous(state, page)) { state.needsSync = true; state.syncVersion++; return; }
      await this.consume(state, page, raw.seq);
      this.assertScope(scope, raw.chat_id, state);
    }).catch(() => {
      // Never publish a partially consumed projection; the next replay rebuilds it over HTTP.
      if (scope === this.deps.getScope() && this.chats.get(raw.chat_id) === state) {
        this.clear(state);
        state.syncVersion++;
      }
    }).finally(() => { state.pendingLive--; });
    state.queue = work;
    return work;
  }

  /** Called synchronously when an SSE connection loses continuity. */
  invalidateLive(): void {
    for (const state of this.chats.values()) { state.needsSync = true; state.syncVersion++; }
  }

  private touch(chatId: string): void {
    const state = this.chats.get(chatId);
    if (state) state.lastAccess = Date.now();
  }

  /**
   * LRU：投影超过 MAX_CACHED_TEAM_CHATS 份时，回收最久没被回放、也没在跑的对话。
   * 挂载中的视图通过 retain 保留投影，运行中的对话也保留。
   */
  private evict(keepChatId: string): void {
    if (this.chats.size <= MAX_CACHED_TEAM_CHATS) return;
    const now = Date.now();
    while (this.chats.size > MAX_CACHED_TEAM_CHATS) {
      let oldestId: string | undefined;
      let oldest = Number.POSITIVE_INFINITY;
      for (const [id, state] of this.chats) {
        if (id === keepChatId || this.mounted.has(id) || state.activeRuns.size > 0 || now - state.lastAccess < TEAM_CHAT_ACTIVE_MS) continue;
        if (state.lastAccess < oldest) { oldest = state.lastAccess; oldestId = id; }
      }
      // 全都在用（或都在跑）：宁可暂时多留几份，也不回收活着的投影
      if (!oldestId) return;
      const state = this.chats.get(oldestId);
      this.chats.delete(oldestId);
      this.deps.clearMedia?.(oldestId);
      state?.adapter.dispose();
    }
  }

  private assertScope(scope: string, chatId: string, state: ChatState): void {
    if (scope !== this.deps.getScope() || this.chats.get(chatId) !== state) throw new Error('Team conversation account changed');
  }

  private clear(state: ChatState): void {
    state.adapter.reset();
    state.hydrated = false; state.needsSync = true;
    state.cursor = 0; state.generation = ''; state.revision = 0; state.highWatermark = 0; state.resetSeq = 0;
    state.turnChangeSets.clear(); state.turnChangeStates.clear(); state.userAnchors.clear(); state.nativeSnapshots.clear();
    state.events = []; state.anchors = []; state.media = []; state.runAnchors.clear(); state.codexAnchors.clear(); state.visibleRuns.clear(); state.runs.clear(); state.runSeqs.clear(); state.results.clear(); state.resultMedia.clear(); state.knownTools.clear(); state.toolNames.clear(); state.nativeTurnIds.clear(); state.textBlocks.clear(); state.activeRuns.clear();
    state.dirty = true; state.lastSnapshot = undefined; state.epoch++;
  }

  private validatePage(page: TeamRawConversationPage, chatId: string): void {
    if (!record(page) || !Array.isArray(page.events) || !sequence(page.next_cursor) || !sequence(page.high_watermark) ||
        typeof page.generation !== 'string' || !page.generation || !sequence(page.revision) || page.next_cursor > page.high_watermark) {
      throw new Error('Invalid Team conversation page');
    }
    for (const raw of page.events) {
      if (!record(raw) || raw.chat_id !== chatId || typeof raw.run_id !== 'string' || !raw.run_id ||
          !['claude', 'codex'].includes(raw.engine) || !sequence(raw.seq) || raw.seq === 0 ||
          !sequence(raw.run_seq) || raw.run_seq === 0 || typeof raw.generation !== 'string' || !raw.generation ||
          !['inbound', 'outbound'].includes(raw.direction) || !record(raw.event) ||
          typeof raw.created_at !== 'string' || !Number.isFinite(Date.parse(raw.created_at)) || raw.seq > page.next_cursor) {
        throw new Error('Invalid Team conversation event');
      }
    }
  }

  private isContiguous(state: ChatState, page: TeamRawConversationPage): boolean {
    let seq = state.cursor;
    const runs = new Map(state.runSeqs);
    for (const raw of page.events) {
      if (raw.seq <= seq) continue;
      if (raw.seq !== seq + 1 || raw.run_seq !== (runs.get(raw.run_id) ?? 0) + 1) return false;
      seq = raw.seq; runs.set(raw.run_id, raw.run_seq);
    }
    return seq === page.next_cursor;
  }

  private async rebuild(chatId: string, state: ChatState, scope: string, first?: TeamRawConversationPage): Promise<void> {
    let page = first ?? await this.deps.fetchPage(chatId, 0);
    this.assertScope(scope, chatId, state);
    this.validatePage(page, chatId);
    const target = page.high_watermark; // 固定快照上界；活跃 run 不得让 hydrate 永远追赶。
    const generation = page.generation;
    const revision = page.revision;
    for (;;) {
      this.validatePage(page, chatId);
      if (page.generation !== generation || page.revision < revision || !this.isContiguous(state, page)) {
        throw new Error('Team conversation changed or has an incomplete run; retry from zero');
      }
      const before = state.cursor;
      await this.consume(state, page, target);
      if (state.cursor >= target) return;
      if (state.cursor === before) throw new Error('Team conversation replay did not advance');
      page = await this.deps.fetchPage(chatId, state.cursor);
      this.assertScope(scope, chatId, state);
    }
  }

  private async consume(state: ChatState, page: TeamRawConversationPage, target: number): Promise<void> {
    state.generation = page.generation; state.revision = page.revision; state.highWatermark = target;
    for (const raw of page.events) {
      if (raw.seq <= state.cursor || raw.seq > target) continue;
      state.dirty = true;
      if (raw.event.type === 'team_branch_reset') {
        const cutoff = raw.event.cutoff_seq;
        if (!sequence(cutoff) || cutoff >= raw.seq || typeof raw.event.anchor_run_id !== 'string' ||
            !['before', 'after'].includes(String(raw.event.mode))) throw new Error('Invalid Team branch reset');
        const keep = (seq: number) => raw.event.mode === 'before' ? seq < cutoff : seq <= cutoff;
        state.events = state.events.filter(event => keep(event.seq));
        state.anchors = state.anchors.filter(anchor => keep(anchor.seq));
        state.media = state.media.filter(media => keep(media.seq));
        for (const [id, value] of state.turnChangeSets) if (!keep(value.seq)) state.turnChangeSets.delete(id);
        for (const [id, value] of state.turnChangeStates) if (!keep(value.seq)) state.turnChangeStates.delete(id);
        for (const [id, value] of state.turnChangeSets) {
          const authorization = state.turnChangeStates.get(id);
          value.detail = { ...value.detail, workspaceState: authorization?.workspaceState ?? 'applied',
            isReversible: authorization?.isReversible === true };
        }
        for (const [id, anchor] of state.userAnchors) if (!keep(anchor.seq)) state.userAnchors.delete(id);
        state.nativeSnapshots.clear();
        for (const [runId, seq] of state.visibleRuns) {
          if (!keep(seq) || (raw.event.mode === 'before' && runId === raw.event.anchor_run_id)) state.visibleRuns.delete(runId);
        }
        state.adapter.reset(); state.runs.clear(); state.results.clear(); state.resultMedia.clear(); state.knownTools.clear(); state.toolNames.clear(); state.nativeTurnIds.clear(); state.textBlocks.clear(); state.runAnchors.clear(); state.codexAnchors.clear(); state.activeRuns.clear();
        for (const anchor of state.anchors) state.runAnchors.set(JSON.stringify([anchor.generation, anchor.runId]), anchor);
        state.branchRevision++; state.resetSeq = raw.seq;
        state.cursor = raw.seq; state.runSeqs.set(raw.run_id, raw.run_seq);
        continue;
      }
      if (!state.visibleRuns.has(raw.run_id)) state.visibleRuns.set(raw.run_id, raw.seq);
      if (raw.event.type === 'team_media') {
        const { source_path, path, mime, blob_id } = raw.event;
        if (typeof source_path !== 'string' || typeof path !== 'string' || typeof mime !== 'string' ||
            (!path && (typeof blob_id !== 'string' || !blob_id))) throw new Error('Invalid Team media event');
        state.media.push({ runId: raw.run_id, seq: raw.seq, sourcePath: source_path, path, mime,
          ...(typeof blob_id === 'string' && blob_id ? { blobId: blob_id } : {}) });
        state.cursor = raw.seq; state.runSeqs.set(raw.run_id, raw.run_seq);
        continue;
      }
      if (raw.event.type === 'team_turn_change_state') {
        this.captureTurnChangeState(state, raw);
        state.cursor = raw.seq; state.runSeqs.set(raw.run_id, raw.run_seq);
        continue;
      }
      if (raw.event.type === 'team_turn_change_set') {
        this.captureTurnChanges(state, raw, raw.event, 'claude-code');
        state.cursor = raw.seq; state.runSeqs.set(raw.run_id, raw.run_seq);
        continue;
      }
      if (raw.event.type === 'team_native_turn_started' || raw.event.type === 'team_native_turn_completed') {
        this.captureNativeTurn(state, raw);
        state.cursor = raw.seq; state.runSeqs.set(raw.run_id, raw.run_seq);
        continue;
      }
      const firstEvent = state.events.length;
      if (raw.event.type === 'team_history_message') {
        // 存量已经翻译好的记录单独投影，绝不包装成虚构的 SDK 消息。
        for (const event of this.legacyEvents(raw)) await this.project(state, raw, event);
        this.indexEvents(state, firstEvent);
        state.cursor = raw.seq;
        state.runSeqs.set(raw.run_id, raw.run_seq);
        continue;
      }
      this.captureAnchor(state, raw);
      const key = JSON.stringify([raw.generation, raw.run_id]);
      // LRU 只回收空闲对话：还有 run 没收到结束事件就说明还在跑
      if (raw.event.type === 'team_run_started') state.activeRuns.add(key);
      else if (raw.event.type === 'team_run_finished') state.activeRuns.delete(key);
      let events: AgentEvent[] = [];
      if (!state.runs.has(key)) {
        state.runs.add(key);
        events.push(...state.adapter.start({ run_id: raw.run_id, generation: raw.generation, engine: raw.engine,
          ...(typeof raw.event.model === 'string' ? { model: raw.event.model } : {}),
          ...(typeof raw.event.context_window === 'number' ? { contextWindow: raw.event.context_window } : {}),
          ...(typeof raw.event.fresh_execution === 'boolean' ? { freshExecution: raw.event.fresh_execution } : {}) }));
      }
      if (raw.event.type === 'team_run_finished') {
        const status = raw.event.status;
        if (status !== 'completed' && status !== 'failed' && status !== 'cancelled') throw new Error('Invalid Team run status');
        events.push(...state.adapter.finish({ run_id: raw.run_id, generation: raw.generation, status,
          ...(typeof raw.event.error === 'string' ? { error: raw.event.error } : {}) }));
      } else if (raw.event.type !== 'team_run_started') {
        events.push(...state.adapter.accept({ engine: raw.engine, run_id: raw.run_id, generation: raw.generation,
          direction: raw.direction, event: raw.event }));
      }
      for (const event of events) await this.project(state, raw, event);
      this.indexEvents(state, firstEvent);
      state.cursor = raw.seq;
      state.runSeqs.set(raw.run_id, raw.run_seq);
    }
  }

  private indexEvents(state: ChatState, first: number): void {
    for (let index = first; index < state.events.length; index++) state.events[index].eventIndex = index - first;
  }

  private legacyEvents(raw: TeamRawConversationEvent): AgentEvent[] {
    const message = raw.event.message;
    if (!record(message) || message.role === 'user') return [];
    const text = typeof message.content === 'string' ? message.content : '';
    const toolUseId = typeof message.call_id === 'string' ? message.call_id : `legacy-${raw.seq}`;
    switch (message.type) {
      case 'text': return [{ type: 'text', data: { text, isFinal: true } }];
      case 'thinking': return [{ type: 'thinking', data: { stage: 'final', blockId: `legacy-${raw.seq}`, text, durationMs: 0 } }];
      case 'tool_use': return [{ type: 'tool_use', data: { toolUseId, toolName: message.tool, input: message.input } }];
      case 'tool_result': return [{ type: 'tool_result_full', data: { toolUseId,
        fullText: typeof message.output === 'string' ? message.output : text } }];
      case 'error': return [{ type: 'error', data: { message: text, isTerminal: true } }];
      default: return [];
    }
  }

  private turnChangeId(raw: TeamRawConversationEvent, turnId: string): string {
    return `team:${raw.chat_id}:${raw.generation}:${raw.run_id}:changes:${turnId}`;
  }

  private captureTurnChangeState(state: ChatState, raw: TeamRawConversationEvent): void {
    const data = raw.event;
    if (raw.direction !== 'inbound' || typeof data.native_turn_id !== 'string' || !data.native_turn_id ||
        typeof data.record_id !== 'string' || !data.record_id || typeof data.digest !== 'string' || !data.digest ||
        (data.workspace_state !== 'applied' && data.workspace_state !== 'undone') || typeof data.is_reversible !== 'boolean' ||
        !Array.isArray(data.incomplete_reasons)) throw new Error('Invalid Team turn change state');
    const id = this.turnChangeId(raw, data.native_turn_id);
    const current = state.turnChangeStates.get(id);
    // A command updates the registered record; an alias must first register its own identity.
    if (data.command_id !== undefined && (typeof data.command_id !== 'string' || !data.command_id ||
        !current || current.recordId !== data.record_id || current.digest !== data.digest)) {
      throw new Error('Unregistered Team turn change state');
    }
    const authorization = { seq: raw.seq, recordId: data.record_id, digest: data.digest,
      workspaceState: data.workspace_state as 'applied' | 'undone', isReversible: data.is_reversible,
      incompleteReasons: this.turnChangeReasons(data.incomplete_reasons) };
    state.turnChangeStates.set(id, authorization);
    const value = state.turnChangeSets.get(id);
    if (value) {
      const incompleteReasons = [...new Set([...value.detail.incompleteReasons, ...authorization.incompleteReasons])];
      value.detail = { ...value.detail, workspaceState: authorization.workspaceState,
        isReversible: authorization.isReversible, incompleteReasons,
        state: incompleteReasons.length ? 'partial' : value.detail.state };
    }
  }

  private turnChangeReasons(values: unknown): TurnChangeIncompleteReason[] {
    const known = new Set<TurnChangeIncompleteReason>(['opaque-tool', 'outside-workspace', 'remote-session', 'file-too-large',
      'binary-file', 'sensitive-file', 'read-failed', 'diff-too-large', 'provider-diff-conflict', 'turn-failed', 'concurrent-workspace']);
    return Array.isArray(values) ? values.filter((value): value is TurnChangeIncompleteReason =>
      typeof value === 'string' && known.has(value as TurnChangeIncompleteReason)) : [];
  }

  private captureTurnChanges(state: ChatState, raw: TeamRawConversationEvent, data: Record<string, unknown>, provider: 'codex' | 'claude-code'): void {
    const turnId = provider === 'codex' ? data.turnId : data.native_turn_id;
    if (typeof turnId !== 'string' || !turnId || typeof data.diff !== 'string' || typeof data.cwd !== 'string' || !data.cwd) return;
    const id = this.turnChangeId(raw, turnId);
    const authorization = state.turnChangeStates.get(id);
    const reasons = this.turnChangeReasons(data.incompleteReasons);
    for (const reason of authorization?.incompleteReasons ?? []) if (!reasons.includes(reason)) reasons.push(reason);
    if (data.isComplete === false && !reasons.includes('provider-diff-conflict')) reasons.push('provider-diff-conflict');
    if (data.hasOpaqueWrite === true && !reasons.includes('opaque-tool')) reasons.push('opaque-tool');
    const previous = state.turnChangeSets.get(id)?.detail;
    const value = projectTurnChangeSet({ id, sessionId: raw.chat_id, anchorClientId: raw.run_id, provider,
      providerTurnId: turnId, cwd: data.cwd, unifiedDiff: data.diff, incompleteReasons: reasons,
      createdAt: previous?.createdAt ?? Date.parse(raw.created_at), completedAt: Date.parse(raw.created_at), terminalState: 'complete' }, 'posix');
    state.turnChangeSets.set(id, { seq: raw.seq, detail: { ...detailTurnChangeSet(value,
      authorization?.workspaceState ?? 'applied', authorization?.isReversible === true), anchorRunId: raw.run_id } });
  }

  private captureNativeTurn(state: ChatState, raw: TeamRawConversationEvent): void {
    const key = JSON.stringify([raw.generation, raw.run_id]);
    const snapshot = raw.event.file_snapshot;
    let fileSnapshot: TeamConversationAnchor['fileSnapshot'] = null;
    if (record(snapshot) && ['session_id', 'run_id', 'commit', 'anchor_id'].every(field => typeof snapshot[field] === 'string' && snapshot[field])) {
      fileSnapshot = { sessionId: snapshot.session_id as string, runId: snapshot.run_id as string,
        commit: snapshot.commit as string, anchorId: snapshot.anchor_id as string };
    }
    const completed = raw.event.type === 'team_native_turn_completed';
    const nativeKey = JSON.stringify([key, raw.event.native_turn_id, completed]);
    state.nativeSnapshots.set(nativeKey, fileSnapshot);
    if (!completed) {
      if (typeof raw.event.native_turn_id === 'string') state.nativeTurnIds.set(key, raw.event.native_turn_id);
      const user = state.userAnchors.get(key);
      if (user) this.upsertAnchor(state, { ...user, fileSnapshot });
      return;
    }
    const current = state.runAnchors.get(key);
    if (!current || typeof raw.event.native_turn_id !== 'string') return;
    const anchor = { ...current, kind: 'assistant' as const, seq: raw.seq, fileSnapshot,
      ...(raw.engine === 'codex' ? { turnId: raw.event.native_turn_id, threadStart: false } : {}) };
    state.runAnchors.set(key, anchor);
    this.upsertAnchor(state, anchor);
    for (const existing of [...state.anchors]) if (existing.runId === raw.run_id && existing.generation === raw.generation && existing.kind === 'assistant' && existing.clientId && existing.turnId === raw.event.native_turn_id) {
      this.upsertAnchor(state, { ...existing, turnId: anchor.turnId, fileSnapshot });
    }
  }

  private upsertAnchor(state: ChatState, anchor: TeamConversationAnchor): void {
    const index = state.anchors.findIndex(existing => anchor.clientId ? existing.clientId === anchor.clientId :
      !existing.clientId && existing.runId === anchor.runId && existing.generation === anchor.generation && existing.kind === anchor.kind && existing.seq === anchor.seq);
    if (index >= 0) state.anchors[index] = anchor;
    else state.anchors.push(anchor);
    if (anchor.kind === 'user') state.userAnchors.set(JSON.stringify([anchor.generation, anchor.runId]), anchor);
  }

  private captureAnchor(state: ChatState, raw: TeamRawConversationEvent): void {
    const event = raw.event;
    const key = JSON.stringify([raw.generation, raw.run_id]);
    const fresh = event.type === 'team_run_started' && event.fresh_execution === true;
    const previous = fresh ? undefined : state.runAnchors.get(key) ?? [...state.runAnchors.values()].reverse()
      .find(anchor => anchor.generation === raw.generation && anchor.engine === raw.engine);
    const anchor: TeamConversationAnchor = { ...previous, kind: 'assistant', runId: raw.run_id, seq: raw.seq,
      generation: raw.generation, engine: raw.engine };
    if (fresh || previous) state.runAnchors.set(key, anchor);
    let observed = false;
    if (raw.engine === 'claude') {
      if (['system', 'user', 'assistant'].includes(String(event.type)) && typeof event.session_id === 'string' && event.session_id) {
        if (anchor.sessionId && anchor.sessionId !== event.session_id) {
          delete anchor.assistantUuid; delete anchor.userUuid; delete anchor.turnId;
          anchor.threadStart = true;
        }
        anchor.sessionId = event.session_id;
        observed = true;
      }
      const message = record(event.message) ? event.message : {};
      const toolReply = Array.isArray(message.content) && message.content.some(block => record(block) && block.type === 'tool_result');
      if ((event.type === 'user' || event.type === 'assistant') && !toolReply && typeof event.uuid === 'string' && event.uuid && !event.parent_tool_use_id) {
        if (event.type === 'user') {
          anchor.userUuid = event.uuid;
          anchor.turnId = event.uuid;
          anchor.threadStart = !anchor.assistantUuid;
          if (raw.direction === 'outbound') this.upsertAnchor(state, { ...anchor, kind: 'user',
            fileSnapshot: state.nativeSnapshots.get(JSON.stringify([key, event.uuid, false])) });
        } else {
          anchor.assistantUuid = event.uuid;
          anchor.threadStart = false;
        }
        observed = true;
      }
    } else {
      const params = record(event.params) ? event.params : {};
      const result = record(event.result) ? event.result : {};
      const thread = record(params.thread) ? params.thread : record(result.thread) ? result.thread : {};
      const turn = record(params.turn) ? params.turn : record(result.turn) ? result.turn : {};
      let tracking = state.codexAnchors.get(key);
      if (!tracking || fresh) {
        tracking = { rootThreadId: previous?.sessionId, completedTurnId: fresh ? undefined : [...state.codexAnchors.values()].reverse()
          .find(value => value.rootThreadId === previous?.sessionId)?.completedTurnId, pendingThreads: new Map(), children: new Set() };
        state.codexAnchors.set(key, tracking);
      }
      if (raw.direction === 'outbound' && event.method === 'turn/start') {
        tracking.userSeq = raw.seq;
        const user: TeamConversationAnchor = { kind: 'user', runId: raw.run_id, seq: raw.seq, generation: raw.generation,
          engine: raw.engine, sessionId: tracking.rootThreadId, threadStart: !tracking.completedTurnId,
          ...(tracking.completedTurnId ? { turnId: tracking.completedTurnId } : {}) };
        this.upsertAnchor(state, user);
      }
      const rpcId = event.id;
      if (raw.direction === 'outbound' && (typeof rpcId === 'string' || typeof rpcId === 'number')) {
        tracking.pendingThreads.delete(rpcId);
        if (['thread/start', 'thread/resume'].includes(String(event.method))) tracking.pendingThreads.set(rpcId, String(event.method));
        return;
      }
      let rootResponse = false;
      if (raw.direction === 'inbound' && event.method === undefined && (typeof rpcId === 'string' || typeof rpcId === 'number')) {
        rootResponse = tracking.pendingThreads.has(rpcId);
        tracking.pendingThreads.delete(rpcId);
      }
      if (raw.direction !== 'inbound') return;
      const source = record(thread.source) ? thread.source : {};
      const child = Object.hasOwn(source, 'subAgent') || Object.hasOwn(source, 'sub_agent') ||
        (typeof thread.source === 'string' && /sub.?agent/i.test(thread.source));
      const sessionId = typeof params.threadId === 'string' ? params.threadId : typeof thread.id === 'string' ? thread.id : undefined;
      if (sessionId && child) tracking.children.add(sessionId);
      if (sessionId && !child && (rootResponse || (!tracking.rootThreadId && event.method === 'thread/started'))) {
        tracking.rootThreadId = sessionId;
        if (anchor.sessionId !== sessionId) { delete anchor.turnId; anchor.threadStart = true; }
        anchor.sessionId = sessionId;
        observed = true;
      }
      if (!sessionId || sessionId !== tracking.rootThreadId || tracking.children.has(sessionId)) return;
      if (typeof turn.id === 'string' && turn.id && ['turn/started', 'turn/completed'].includes(String(event.method))) {
        anchor.turnId = turn.id;
        anchor.threadStart = false;
        if (event.method === 'turn/completed') tracking.completedTurnId = turn.id;
        observed = true;
      } else if (event.method === 'thread/started' && !anchor.turnId) {
        anchor.threadStart = true;
        observed = true;
      }
    }
    if (observed) {
      state.runAnchors.set(key, anchor);
      if (anchor.userUuid && raw.engine === 'claude' && event.type === 'user' && raw.direction === 'outbound') return;
      this.upsertAnchor(state, anchor);
    }
  }

  private attachAnchor(state: ChatState, raw: TeamRawConversationEvent, clientId?: string): void {
    const key = JSON.stringify([raw.generation, raw.run_id]);
    const anchor = state.runAnchors.get(key);
    if (!anchor || !clientId) return;
    if (raw.engine === 'codex') {
      const params = record(raw.event.params) ? raw.event.params : {};
      const thread = record(params.thread) ? params.thread : {};
      const threadId = typeof params.threadId === 'string' ? params.threadId : thread.id;
      const root = state.codexAnchors.get(key)?.rootThreadId;
      // 子线程的输出不能获得父会话的回退/分叉动作。
      if (!root || (threadId !== undefined && threadId !== root)) return;
    }
    const updated = { ...anchor, seq: raw.seq, clientId,
      ...(state.nativeTurnIds.has(key) ? { turnId: state.nativeTurnIds.get(key) } : {}) };
    const index = state.anchors.findIndex(existing => existing.clientId === clientId);
    if (index >= 0) state.anchors[index] = updated;
    else state.anchors.push(updated);
  }

  private async presentToolResult(state: ChatState, raw: TeamRawConversationEvent, event: AgentEvent, projected: ToolResultProjection, prefix: string, toolId?: unknown): Promise<void> {
    const persistId = projected.persistId;
    const nativeItems = projected.processMedia ?? [];
    const generated = event.type === 'tool_result_full' || nativeItems.length
      ? generatedImageMedia(state.toolNames.get(`${prefix}:${toolId}`), projected.content) : [];
    const media = await projectToolProcessMedia(projected.content, generated.length ? generated : nativeItems,
      values => this.deps.resolveMedia?.(raw.chat_id, raw.run_id, values, state.media) ?? Promise.resolve([]),
      incoming => {
        const merged = mergeToolProcessMedia(state.resultMedia.get(persistId) ?? [], incoming);
        state.resultMedia.set(persistId, merged);
        return merged;
      }, generated.length ? nativeItems : []);
    state.resultMedia.set(persistId, media.media);
    // Native bytes remain only in the raw CP stream and pending projection; IPC carries references.
    const { processMedia: _bytes, ...data } = record(event.data) ? event.data : {};
    const presented = { ...event, data };
    this.attachAnchor(state, raw, persistId);
    state.events.push({ event: presented, persistId, resolvedContent: media.content, createdAt: projected.createdAt,
      runId: raw.run_id, seq: raw.seq, eventIndex: 0, generation: raw.generation, engine: raw.engine });
  }

  private async project(state: ChatState, raw: TeamRawConversationEvent, incoming: AgentEvent): Promise<void> {
    // 不把账号用量、SDK 会话身份、内部生命周期令牌混进聊天展示通道。
    if (incoming.type === 'image' && incoming.source === 'codex' && record(incoming.data) && incoming.data.kind === 'generation') {
      const data = incoming.data;
      const key = `${raw.generation}:${raw.run_id}:image:${data.blockId}`;
      if (state.textBlocks.has(key)) return;
      let item: NativeToolMedia | undefined;
      if (typeof data.url === 'string' && data.url.startsWith('data:')) {
        const match = /^data:(image\/[\w.+-]+);base64,([A-Za-z\d+/=\s]+)$/.exec(data.url);
        if (match) item = { kind: 'image', data: match[2], mimeType: match[1], delivered: true };
      } else if (typeof data.path === 'string' || typeof data.url === 'string') {
        item = { kind: 'image', ...(typeof data.path === 'string' ? { path: data.path } : { url: data.url as string }), delivered: true };
      }
      const media = item ? await this.deps.resolveMedia?.(raw.chat_id, raw.run_id, [item], state.media) : [];
      if (!media?.[0]) return;
      const filename = typeof data.path === 'string' ? data.path.split('/').at(-1)! : `${data.blockId}.png`;
      const projection = projectGeneratedImageDelivery(incoming, { url: media[0].url, filename });
      if (!projection) return;
      state.textBlocks.set(key, 'published');
      for (const projected of projection.events) await this.project(state, raw, projected.event);
      return;
    }
    if (incoming.type === 'turn_diff') {
      if (incoming.source === 'codex' && record(incoming.data)) this.captureTurnChanges(state, raw, incoming.data, 'codex');
      return;
    }
    if (['account_usage', 'session_id'].includes(incoming.type)) return;
    const event: AgentEvent = { type: incoming.type, data: incoming.data,
      ...(incoming.source ? { source: incoming.source } : {}), ...(incoming.agentMeta ? { agentMeta: incoming.agentMeta } : {}) };
    const data = record(event.data) ? event.data : {};
    const prefix = `team:${raw.chat_id}:${raw.generation}:${raw.run_id}`;
    let persistId: string | undefined;
    let resolvedContent: string | undefined;
    let resultState = state.results.get(prefix);
    if (!resultState) state.results.set(prefix, resultState = createToolResultProjectionState());
    let known = state.knownTools.get(prefix);
    if (!known) state.knownTools.set(prefix, known = new Set());
    if (event.type === 'tool_result' || event.type === 'tool_result_full') {
      const projected = projectToolResult(resultState, event.type, data, {
        createId: () => `${prefix}:result:${typeof data.toolUseId === 'string' ? data.toolUseId :
          Array.isArray(data.toolUseIds) ? data.toolUseIds[0] : raw.seq}`,
        now: Date.parse(raw.created_at), knownToolUseIds: known,
      });
      if (!projected) return;
      const toolId = typeof data.toolUseId === 'string' ? data.toolUseId : Array.isArray(data.toolUseIds) ? data.toolUseIds[0] : undefined;
      await this.presentToolResult(state, raw, event, projected, prefix, toolId);
      return;
    }
    if (event.type === 'tool_use' && typeof data.toolUseId === 'string') {
      known.add(data.toolUseId);
      if (typeof data.toolName === 'string') state.toolNames.set(`${prefix}:${data.toolUseId}`, data.toolName);
      persistId = `${prefix}:tool:${data.toolUseId}`;
      state.textBlocks.delete(prefix);
    } else if (event.type === 'text') {
      // vendor 的 delta/final 可能只有 final 才带 UUID；用块边界保持同一展示标识。
      persistId = state.textBlocks.get(prefix) ?? `${prefix}:text:${raw.seq}:${state.events.length}`;
      state.textBlocks.set(prefix, persistId);
      if (data.isFinal === true || data.delta === false) state.textBlocks.delete(prefix);
      event.data = { ...data, blockId: persistId };
    } else if (event.type === 'thinking' && typeof data.blockId === 'string') {
      persistId = `${prefix}:thinking:${data.blockId}`;
      event.data = { ...data, blockId: persistId };
    } else if (event.type === 'done' || event.type === 'error') {
      let orphanIndex = 0;
      for (const { toolUseId, projection } of flushPendingToolResults(resultState, {
        createId: () => `${prefix}:orphan:${raw.seq}:${orphanIndex++}`, now: Date.parse(raw.created_at),
      })) {
        await this.presentToolResult(state, raw, { type: 'tool_result_full', data: { toolUseId, fullText: projection.content } }, projection, prefix, toolUseId);
      }
      persistId = `${prefix}:${event.type}:${raw.seq}`;
      state.textBlocks.delete(prefix);
    }
    this.attachAnchor(state, raw, persistId);
    state.events.push({ event, ...(persistId ? { persistId } : {}), ...(resolvedContent !== undefined ? { resolvedContent } : {}),
      createdAt: Date.parse(raw.created_at), runId: raw.run_id, seq: raw.seq, eventIndex: 0, generation: raw.generation, engine: raw.engine });
  }
}
