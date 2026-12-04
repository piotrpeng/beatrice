import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import { buildTurnUsageDetails } from '../../../../shared/turnUsageDetails';
import { teamApi } from '../api';
import { refreshTeamEventQueries, teamQueryClient } from '../query/client';
import { splitIssueRef } from './model';
import { conversationNotifyDelayMs, createInitialState, isDeferrableConversationEvent, reduceConversationEvent, type SessionChatState, type ChatMessage as NativeMessage } from '@/lib/makerChatStore';
import type { TeamConversationEvent, TeamConversationAnchor, TeamConversationMedia } from '../../../../shared/teamConversation';
import type { TurnChangeSetDetail } from '../../../../shared/turnChangeSet';
import { useTeamEvents } from '../events';
import type { ChatMessage } from './model';

export interface NativeConversation {
  state: SessionChatState | null;
  generation: string;
  revision: number;
  loaded: boolean;
  visibilityAuthoritative: boolean;
  error: unknown;
  events: TeamConversationEvent[];
  anchors: TeamConversationAnchor[];
  messageRuns: Record<string, string>;
  visibleRunIds: string[];
  media: TeamConversationMedia[];
  turnChangeSets: TurnChangeSetDetail[];
}
const initial = (): NativeConversation => ({ state: null, generation: '', revision: 0, loaded: false, visibilityAuthoritative: false, error: null, events: [], anchors: [], messageRuns: {}, visibleRunIds: [], media: [], turnChangeSets: [] });

/** A per-view cursor: reconnect invalidations are serialized and a missed notification is repaired by replay. */
export function useTeamConversation(chatId: string | null) {
  const [snapshot, setSnapshot] = useState<NativeConversation>(initial);
  const refreshRef = useRef<(reset?: boolean) => void>(() => {});
  const completionTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const normalCompletions = useRef(new Set<string>());
  useEffect(() => {
    setSnapshot(initial());
    if (!chatId) return;
    const viewId = crypto.randomUUID();
    void window.electronAPI.team.retainConversation?.(chatId, viewId, true).catch(() => {});
    let disposed = false;
    let busy = false;
    let requested = false;
    // 进页面不要求主进程重建：它已有的投影直接给完整快照，再从游标往后补。
    let resetRequested = false;
    let cursor = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retries = 0;
    let current = initial();
    // 和 Solo 同一个刷新节奏：文字增量、工具 / 思考这类高频事件攒到下一拍（32ms，打字时 250ms）再渲染；
    // 首次加载、重建、结束 / 出错 / 交互这些控制事件立刻渲染，顺带带上已攒着的。
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const publish = (urgent: boolean) => {
      if (urgent) {
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
        setSnapshot(current);
      } else if (!flushTimer) {
        flushTimer = setTimeout(() => { flushTimer = null; if (!disposed) setSnapshot(current); }, conversationNotifyDelayMs());
      }
    };
    // 增量维护去重键，追加事件时无需遍历整段历史。
    const seen = new Set<string>();
    const refresh = async (reset = false) => {
      requested = true;
      resetRequested ||= reset;
      if (busy) return;
      busy = true;
      clearTimeout(retryTimer);
      try {
        while (requested && !disposed) {
          requested = false;
          const replace = resetRequested;
          resetRequested = false;
          const page = await window.electronAPI.team.replayConversation({ chatId, afterSeq: cursor, ...(replace ? { reset: true } : {}) });
          if (disposed) return;
          retries = 0;
          if (current.error) { current = { ...current, error: null }; publish(true); }
          // 主进程说这轮对账没有任何变化：不重建 state，也不 setSnapshot
          if (page.unchanged) {
            cursor = page.next_cursor;
            continue;
          }
          const restart = replace || page.reset === true || current.generation !== page.generation;
          let state = restart ? null : current.state;
          // 历史数组和消息映射只在这一页真有新事件时才复制一份（只带锚点 / 媒体变化的对账页不复制整段历史）
          let events: NativeConversation['events'] = restart ? [] : current.events;
          let messageRuns: NativeConversation['messageRuns'] = restart ? {} : current.messageRuns;
          let copied = restart;
          if (restart) seen.clear();
          let urgent = restart || !current.loaded;
          let fresh = 0;
          for (const entry of [...page.events].sort((a, b) => a.seq - b.seq || a.eventIndex - b.eventIndex)) {
            const key = `${entry.generation}:${entry.seq}:${entry.eventIndex}`;
            if (seen.has(key)) continue;
            seen.add(key);
            if (!copied) { events = [...events]; messageRuns = { ...messageRuns }; copied = true; }
            fresh++;
            urgent ||= !isDeferrableConversationEvent(entry.event);
            const previousLength = state?.messages.length ?? 0;
            state = reduceConversationEvent(state ?? createInitialState(entry.engine === 'codex' ? 'codex' : 'claude-code'), entry);
            for (let index = previousLength; index < state.messages.length; index++) messageRuns[state.messages[index].clientId] = entry.runId;
            events.push(entry);
          }
          cursor = page.next_cursor ?? page.high_watermark;
          current = { state, events, anchors: page.anchors, visibleRunIds: page.visibleRunIds, media: page.media, turnChangeSets: page.turnChangeSets, messageRuns, generation: page.generation, revision: page.revision, loaded: true, visibilityAuthoritative: page.high_watermark > 0, error: null };
          // 没有新事件的对账页只可能带来锚点、媒体这类元数据变化，不攒
          publish(urgent || fresh === 0);
          if (cursor < page.high_watermark) requested = true;
        }
      } catch (error) {
        if (!disposed) {
          current = { ...current, error };
          publish(true);
          if (retries++ < 3) retryTimer = setTimeout(() => void refresh(), 500 * 2 ** (retries - 1));
        }
      } finally { busy = false; }
    };
    refreshRef.current = (reset) => { void refresh(reset); };
    void refresh();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      disposed = true;
      void window.electronAPI.team.retainConversation?.(chatId, viewId, false).catch(() => {});
      document.removeEventListener('visibilitychange', onVisible);
      clearTimeout(retryTimer);
      clearTimeout(completionTimer.current);
      normalCompletions.current.clear();
      if (flushTimer) clearTimeout(flushTimer);
      refreshRef.current = () => {};
    };
  }, [chatId]);
  useTeamEvents((event) => {
    if (event.type === 'reset' || event.type === 'project_access:changed' ||
      (event.type === 'connection' && event.state === 'open')) {
      clearTimeout(completionTimer.current);
      refreshRef.current(true);
      return;
    }
    if (!chatId || event.payload?.chat_id !== chatId) return;
    if (event.type === 'run:completed') {
      const runId = event.payload.run_id ?? event.payload.id;
      if (typeof runId === 'string' && normalCompletions.current.has(runId)) return;
      // 正常的 chat:done 会先到并重放，漏收时用完成事件兜底。
      clearTimeout(completionTimer.current);
      completionTimer.current = setTimeout(() => refreshRef.current(), 100);
    } else if (['chat:engine_event', 'chat:done', 'chat:command_result', 'chat:projection_changed'].includes(event.type)) {
      if (event.type === 'chat:done') {
        const runId = event.payload.run_id;
        if (typeof runId === 'string') {
          const seen = normalCompletions.current;
          seen.add(runId);
          if (seen.size > 64) seen.delete(seen.values().next().value!);
        }
        clearTimeout(completionTimer.current);
      }
      refreshRef.current();
    }
  });
  const refresh = useCallback(() => refreshRef.current(), []);
  return { ...snapshot, refresh };
}

/** Only root prose reaches the reply renderer and can carry CP attachment metadata. */
export function isConversationMetadataReply(message: NativeMessage): boolean {
  return message.role === 'assistant' && !message.parentToolUseId && !message.systemCardType;
}

/** Metadata supplies user attachments/failures; raw events alone supply agent prose. */
export function conversationMessages(native: NativeConversation, metadata: ChatMessage[], pendingRunIds: readonly string[] = [], history: { hasMore: boolean } = { hasMore: false }): NativeMessage[] {
  const raw = native.state?.messages ?? [];
  const rawRuns = new Set(native.events.map((entry) => entry.runId));
  const coveredRuns = new Set(metadata.flatMap((message) => (message.role === 'user' || message.wakeup_id) && message.run_id ? [message.run_id] : []));
  const pendingRuns = new Set(pendingRunIds);
  // Replay still owns full runtime state and anchors. Only prose follows CP pagination;
  // execution order cannot identify this window because queued inputs may be prioritized.
  // Raw-first prose waits for CP/pending reconciliation, without dropping its replay events.
  const inHistoryWindow = (runId: string | null | undefined) => !history.hasMore || Boolean(runId &&
    (coveredRuns.has(runId) || pendingRuns.has(runId)));
  const failedRuns = new Set(metadata.filter((message) => message.failure_reason).map((message) => message.run_id));
  const rows = raw.filter((message) => inHistoryWindow(native.messageRuns[message.clientId]) && !(message.role === 'error' && failedRuns.has(native.messageRuns[message.clientId])));
  const visible = new Set([...native.visibleRunIds, ...pendingRunIds]);
  // 已有原生回复的运行、已在列的消息 id：用 Set 查，不在 metadata 循环里反复扫原生消息（长对话是 原生数 × 元数据数）
  const repliedRuns = new Set(raw.filter(isConversationMetadataReply).map((row) => native.messageRuns[row.clientId]));
  const rowIds = new Set(rows.map((row) => row.clientId));
  for (const message of metadata) {
    // 已忽略的失败回复整条不显示；它的原始报错行已经由上面的 failedRuns 过滤掉
    if (message.failure_dismissed) continue;
    if (message.role !== 'user' && !inHistoryWindow(message.run_id)) continue;
    if (native.loaded && native.visibilityAuthoritative && message.run_id && !visible.has(message.run_id) && !rawRuns.has(message.run_id)) continue;
    if (message.role === 'assistant' && !message.failure_reason && message.run_id && rawRuns.has(message.run_id)) {
      if (!repliedRuns.has(message.run_id)) {
        rows.push({ clientId: message.id, role: 'assistant', content: message.content === 'Stopped.' ? message.content : '', createdAt: message.created_at });
        rowIds.add(message.id);
      }
      continue;
    }
    if (rowIds.has(message.id)) continue;
    rowIds.add(message.id);
    rows.push({ clientId: message.id, role: message.failure_reason ? 'error' : message.role, content: message.role === 'user' ? splitIssueRef(message.content).text : message.content, createdAt: message.created_at, ...(message.failure_reason ? { errorReason: message.failure_reason } : {}) } as NativeMessage);
  }
  return rows.sort((a, b) => Date.parse(a.createdAt ?? '') - Date.parse(b.createdAt ?? ''));
}

interface ConversationRunMetadata {
  id: string;
  model: string;
  status: string;
  started_at?: string | null;
  completed_at?: string | null;
  usage: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_creation_tokens: number; cost_usd: number };
}

/** Shared query cache deduplicates the same run across page, dock and floating views. */
export function useConversationRunMetadata(runIds: readonly string[]) {
  const ids = [...new Set(runIds)].sort();
  // 统一用渲染进程的共享 client：组件不一定在 QueryClientProvider 里（测试、
  // 停靠窗、浮窗都直接挂），和下面的 useQueries 保持同一份缓存。
  const queryClient = teamQueryClient;
  const changedDuringBatch = useRef(new Set<string>());
  // 已完成的运行一次批量取回（`GET /team/v1/runs?ids=`，最多 100 个），写进各自的
  // query 缓存；状态、用量事件和重连按运行 id 标记过期。
  const missing = ids.filter((id) => queryClient.getQueryData(['team', 'conversation-run', id]) === undefined);
  const batchIds = missing.slice(0, 100);
  const batch = useQuery({
    queryKey: ['team', 'conversation-run-batch', batchIds.join(',')],
    queryFn: async () => {
      if (!batchIds.length) return 0;
      const rows = await teamApi.get<ConversationRunMetadata[]>(
        `/team/v1/runs?ids=${encodeURIComponent(batchIds.join(','))}`,
      );
      for (const row of rows) {
        const queryKey = ['team', 'conversation-run', row.id];
        queryClient.setQueryData(queryKey, row);
        if (changedDuringBatch.current.delete(row.id)) {
          void queryClient.invalidateQueries({ queryKey, exact: true, refetchType: 'none' });
        }
      }
      return rows.length;
    },
    enabled: batchIds.length > 0,
    staleTime: Infinity,
  }, teamQueryClient);
  const queries = useQueries({ queries: ids.map((id) => ({
    queryKey: ['team', 'conversation-run', id],
    queryFn: () => teamApi.get<ConversationRunMetadata>(`/team/v1/runs/${encodeURIComponent(id)}`),
    staleTime: Infinity,
    // 批量取完后 batchIds 变空，那个禁用的空 key 查询会一直 pending；只在批量真在取时才等它
    enabled: !batchIds.length || !batch.isPending,
  })) }, teamQueryClient);
  useTeamEvents((event) => {
    const invalidate = (id: string) => {
      const queryKey = ['team', 'conversation-run', id];
      if (batchIds.includes(id)) changedDuringBatch.current.add(id);
      void refreshTeamEventQueries(queryClient, { queryKey, exact: true });
    };
    if (event.type === 'reset' || event.type === 'project_access:changed') {
      for (const id of ids) invalidate(id);
      return;
    }
    if (!['run:queued', 'run:dispatched', 'run:running', 'run:waiting', 'run:cancelled', 'run:failed', 'run:completed', 'run:usage'].includes(event.type)) return;
    const id = event.payload?.run_id ?? event.payload?.id;
    if (typeof id === 'string' && ids.includes(id)) {
      invalidate(id);
    }
  });
  // Map 只在数据真变了才换引用：下游 streamMessages / metadataById 的 useMemo 才有意义（打字时不重算整串消息）
  const cache = useRef<{ ids: readonly string[]; data: ReadonlyArray<ConversationRunMetadata | undefined>; map: Map<string, ConversationRunMetadata> } | null>(null);
  const data = queries.map((query) => query.data);
  if (!cache.current || cache.current.ids.length !== ids.length || cache.current.ids.some((id, index) => id !== ids[index]) ||
      cache.current.data.some((entry, index) => entry !== data[index])) {
    cache.current = { ids, data, map: new Map(ids.flatMap((id, index) => data[index] ? [[id, data[index]!] as const] : [])) };
  }
  return cache.current.map;
}

/** 消息行按 id 建表：反复在数组里 find 是 O(N·M)，长对话加流式增量会被放大 */
export function messagesByIdMap(messages: readonly ChatMessage[]): Map<string, ChatMessage> {
  return new Map(messages.map((message) => [message.id, message]));
}

export function applyConversationRunMetadata(messages: NativeMessage[], messageRuns: NativeConversation['messageRuns'], metadataById: ReadonlyMap<string, ChatMessage>, runs: ReadonlyMap<string, ConversationRunMetadata>): NativeMessage[] {
  const finals = new Map<string, string>();
  for (const message of messages) {
    const runId = messageRuns[message.clientId] ?? metadataById.get(message.clientId)?.run_id;
    if (runId && isConversationMetadataReply(message)) finals.set(runId, message.clientId);
  }
  return messages.map((message) => {
    const runId = messageRuns[message.clientId] ?? metadataById.get(message.clientId)?.run_id;
    const run = runId ? runs.get(runId) : undefined;
    if (!run || finals.get(runId!) !== message.clientId || !run.completed_at) return message;
    const usage = run.usage;
    const details = buildTurnUsageDetails({ inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, cacheReadTokens: usage.cache_read_tokens, cacheCreateTokens: usage.cache_creation_tokens, model: run.model, turnDurationMs: run.started_at ? Date.parse(run.completed_at) - Date.parse(run.started_at) : undefined });
    return { ...message, turnUsageDetails: details ?? undefined, ...(usage.cost_usd > 0 ? { turnCostUsd: usage.cost_usd, turnCostIsEstimate: true } : {}) };
  });
}

/**
 * 把渲染出来的每条原生消息对回 CP 的消息行（附件、失败、引用、重试都从消息行来）。
 * 先在 metadata / 原生消息上各建一张表，再逐条查；不要对每条消息 `find` 一遍数组（O(N·M)）。
 */
export function chatMetadataIndex(
  streamMessages: readonly NativeMessage[],
  messagesById: ReadonlyMap<string, ChatMessage>,
  messageRuns: NativeConversation['messageRuns'],
  nativeMessages: readonly NativeMessage[] | undefined,
): Map<string, ChatMessage | undefined> {
  // 同一个 run 的最后一条原生回复：CP 的用户消息行按它对应到 assistant 那条消息行
  const lastReplyByRun = new Map<string, string>();
  for (const entry of nativeMessages ?? []) {
    const runId = messageRuns[entry.clientId];
    if (runId && isConversationMetadataReply(entry)) lastReplyByRun.set(runId, entry.clientId);
  }
  // 该 run 的第一条 assistant 消息行（原来用 messages.find，保持同样的取第一条口径）
  const firstAssistantByRun = new Map<string, ChatMessage>();
  for (const row of messagesById.values()) {
    if (row.role === 'assistant' && row.run_id && !firstAssistantByRun.has(row.run_id)) firstAssistantByRun.set(row.run_id, row);
  }
  return new Map(streamMessages.map((message) => {
    const runId = messageRuns[message.clientId];
    const lastReply = runId ? lastReplyByRun.get(runId) : undefined;
    const row = messagesById.get(message.clientId) ?? (lastReply === message.clientId && runId ? firstAssistantByRun.get(runId) : undefined);
    return [message.clientId, row] as const;
  }));
}

/** Only CP user metadata owns visible turn cards; replay row ids are not user ids. */
export function conversationTurnChangeSets(native: NativeConversation, metadata: ChatMessage[]): TurnChangeSetDetail[] {
  return native.turnChangeSets.flatMap((detail) => {
    const owner = metadata.find((message) => message.role === 'user' && message.run_id === detail.anchorRunId);
    return owner ? [{ ...detail, anchorClientId: owner.id }] : [];
  });
}
