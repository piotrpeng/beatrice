/**
 * RemoteQuery — a "fake SDK Query" that fulfils the @anthropic-ai/claude-agent-sdk
 * Query interface by translating each call into NDJSON RPC against a remote
 * cc-manager daemon.
 *
 * Lifecycle:
 *   const remote = await createRemoteQuery({ client, sessionId, startParams });
 *   for await (const message of remote) { ... }
 *   await remote.setModel('claude-haiku-4-5');
 *   await remote.interrupt();
 *   await remote.close();
 *
 * Threading model: events arrive as RpcNotifications and are queued; the
 * AsyncIterator pulls them in FIFO order. setModel/etc. issue RPC requests
 * and await the matching response.
 *
 * The returned object covers the Query subset ClaudeCodeAgent actually calls,
 * including rewindFiles. supportedModels / mcpServerStatus stay unexposed.
 */
// Modified by the Kwork project.

import { randomUUID } from 'node:crypto';
import { createAsyncQueue } from './async-queue.js';
import { NOTIFICATIONS, METHODS, readClaudeInputUuid } from './protocol.js';
import type {
  ContextUsageSnapshot,
  QueryContextUsageNotification,
  QueryEventNotification,
  QueryRewindFilesResult,
  QueryStartParams,
  QueryStartResult,
  SessionAttachResult,
  SessionClosedNotification,
} from './protocol.js';
import { RpcClientError, type RpcClient } from './client.js';

export interface RemoteQueryOptions {
  /** Connected + hello'd RpcClient. Caller owns lifecycle. */
  client: RpcClient;
  /** Session id (manager-side). Must match the one used at create / attach. */
  sessionId: string;
}

export interface CreateRemoteQueryOptions extends RemoteQueryOptions {
  /**
   * If set, calls `query/start` to create a new session before yielding the
   * remote query. Mutually exclusive with `attach`.
   */
  startParams?: Omit<QueryStartParams, 'sessionId'>;
  /**
   * If set, calls `session/attach` to resume an existing session. Mutually
   * exclusive with `startParams`. Optional `sinceSeq` is forwarded so the
   * server can replay missed events (Phase 5).
   */
  attach?: { sinceSeq?: number };
  /**
   * Per-request RPC timeout (ms). Applied to query/start, query/send,
   * setModel/setPermissionMode/applyFlagSettings/interrupt, query/close.
   * 不传 = 无 timeout (request 永远等); 强烈建议传, 否则 daemon hang 时
   * client send 路径无限等。RPC 默认 timeoutMs=15_000 跟 cc-manager-client
   * 顶层 RPC_REQUEST_TIMEOUT_MS 对齐。
   */
  rpcTimeoutMs?: number;
  /**
   * Timeout for query/getContextUsage only. That control request asks Claude
   * to rebuild a full token breakdown and often exceeds the 15s send timeout.
   * Default: 60_000. Send/interrupt stay on rpcTimeoutMs.
   */
  contextUsageTimeoutMs?: number;
  /** Called when the manager reports that ring-buffer replay lost events
   *  (mid-turn reattach 超出内存 buffer 容量)。jsonl recovery 会兜底, 仅用于日志。 */
  onReplayLossy?: (result: SessionAttachResult) => void;
  /**
   * 传了就启用「断线自动续传」:底层 RPC 流断掉时不再把这一轮判成会话结束,
   * 而是退避重连 —— 调这个回调拿一条新的 RpcClient(调用方负责重建传输层并
   * 重新注册 reverse-RPC handler),再用 `sinceSeq` 从断点续上,事件继续推进
   * 同一个 messageQueue,迭代器全程不结束。
   *
   * 不传 = 保持旧行为(流一断就 end)。SSH / 局域网这类链路不需要。
   */
  reopen?: () => Promise<RpcClient>;
}

/**
 * 重连退避节奏(ms)。累计约 75s —— 够扛穿一次 VPN 抖动或链路切换。
 *
 * ponytail: 固定数组,退完还连不上就按会话结束处理。要扛更长的断网再换成
 * 无上限退避 + 显式「重连中」UI 态。
 */
const RECONNECT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000, 15_000];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    (timer as { unref?: () => void }).unref?.();
  });
}

export interface RemoteQuery extends AsyncIterable<unknown> {
  /** Session id. */
  readonly sessionId: string;
  /** Push a user message into the session's input queue (transports to query/send RPC). */
  send(message: unknown): Promise<void>;
  /** Forward to query/setModel. */
  setModel(model?: string): Promise<void>;
  /**
   * Forward to query/setPermissionMode.
   * `hostPermissionMode` 是 ChatInput 档(含 ask);SDK 切 plan / Auto 回落时不要传,以免把 Ask 冲掉。
   */
  setPermissionMode(mode: string, hostPermissionMode?: string): Promise<void>;
  /** Synchronous confirmed remote SDK mode. Unknown/disconnected/closed returns null. */
  getExecutionPlanMode(): boolean | null;
  /** Forward to query/applyFlagSettings. */
  applyFlagSettings(settings: Record<string, unknown>): Promise<void>;
  /** Forward to query/getContextUsage. */
  getContextUsage(): Promise<unknown>;
  /** Forward to query/interrupt. */
  interrupt(): Promise<void>;
  /**
   * Forward to query/stopTask — stop a single background task (subagent /
   * workflow). Old daemons without this method reject the RPC; callers should
   * degrade gracefully (maker-core catches and warns).
   */
  stopTask(taskId: string): Promise<void>;
  /**
   * Forward to query/rewindFiles. Old daemons reject UNKNOWN_METHOD;
   * callers treat that as canRewind:false.
   */
  rewindFiles(userUuid: string, opts?: { dryRun?: boolean }): Promise<QueryRewindFilesResult>;
  /**
   * Close: ends the local iterator and calls query/close on manager.
   * After close, send/setModel/etc. all reject. Iterator yields done.
   */
  close(): Promise<void>;
  /**
   * Detach: ends the local iterator without query/close, preserving the
   * daemon-side session for later reattach.
   */
  detach(): Promise<void>;
}

export async function createRemoteQuery(opts: CreateRemoteQueryOptions): Promise<RemoteQuery> {
  if (opts.startParams && opts.attach) {
    throw new Error('createRemoteQuery: startParams and attach are mutually exclusive');
  }
  if (!opts.startParams && !opts.attach) {
    throw new Error('createRemoteQuery: must specify either startParams or attach');
  }

  const messageQueue = createAsyncQueue<{ seq: number; message: unknown }>();
  let closed = false;
  let executionPlanMode: boolean | null = null;
  let connected = false;
  let reconnectPromise: Promise<SessionAttachResult | null> | null = null;
  let interruptGeneration = 0;
  let latestContextUsageRevision = 0;
  // round-14: 所有内部 RPC 走同款 timeout 兜底, 跟 cc-manager-client 顶层 RPC
  // 一致 (greptile P2 finding remote-query.ts:172)。daemon hang 时 send/control
  // 路径不会无限等。
  const rpcOpts = opts.rpcTimeoutMs !== undefined ? { timeoutMs: opts.rpcTimeoutMs } : {};
  const contextUsageOpts = {
    timeoutMs: opts.contextUsageTimeoutMs ?? 60_000,
  };

  /**
   * 当前这条 RPC 连接。断线重连会把它换成新的一条,所以下面所有 RPC 都必须
   * 走这个变量,不能再读 `opts.client`(那是最初那条,重连后已经死了)。
   */
  let client = opts.client;
  /** 最后一条收到的事件 seq —— 重连时用它 `sinceSeq` 从断点续。 */
  let lastSeq: number | undefined;

  // Subscribe to notifications for this session BEFORE start/attach to avoid
  // racing the first event (init message arrives immediately after start).
  const onNotification = (n: { method: string; params: unknown }): void => {
    if (n.method === NOTIFICATIONS.QUERY_EVENT) {
      const evt = n.params as QueryEventNotification;
      if (evt.sessionId === opts.sessionId && !closed) {
        if (lastSeq !== undefined && evt.seq <= lastSeq) return;
        lastSeq = evt.seq;
        executionPlanMode = typeof evt.executionPlanMode === 'boolean' ? evt.executionPlanMode : null;
        messageQueue.push({ seq: evt.seq, message: evt.message });
      }
      return;
    }
    if (n.method === NOTIFICATIONS.QUERY_CONTEXT_USAGE) {
      const evt = n.params as QueryContextUsageNotification;
      if (evt.sessionId === opts.sessionId) {
        enqueueContextUsage(evt.contextUsage);
      }
      return;
    }
    if (n.method === NOTIFICATIONS.SESSION_CLOSED) {
      const evt = n.params as SessionClosedNotification;
      if (evt.sessionId === opts.sessionId) {
        if (!closed) {
          closed = true;
          messageQueue.end();
        }
      }
      return;
    }
    if (n.method === NOTIFICATIONS.CLIENT_REPLACED) {
      const evt = n.params as { sessionId: string };
      if (evt.sessionId === opts.sessionId) {
        if (!closed) {
          closed = true;
          messageQueue.end();
        }
      }
      return;
    }
  };

  let unsubscribe = client.subscribe(onNotification);
  let unsubscribeClose = client.subscribeClose(handleStreamClose);

  function resubscribe(next: RpcClient): void {
    unsubscribe();
    unsubscribeClose();
    client = next;
    unsubscribe = client.subscribe(onNotification);
    unsubscribeClose = client.subscribeClose(handleStreamClose);
  }

  /** 放弃续传,按会话结束收尾(旧行为)。 */
  function endStream(): void {
    if (closed) return;
    closed = true;
    unsubscribe();
    unsubscribeClose();
    messageQueue.end();
  }

  // Lifecycle: when the underlying RPC stream closes (peer hung up — daemon
  // killed by force-upgrade / SIGKILL / network blip / restart), treat it as
  // an implicit session end. Without this, the async iterator wedges on an
  // empty queue forever — SESSION_CLOSED notification may have been lost in
  // the truncated write buffer of a dying daemon.
  // The U2 fallback in ClaudeCodeAgent's startForwardLoop relies on the
  // iterator actually returning to push its error event; we deliver that
  // signal here.
  //
  // 例外:配了 `reopen` 的链路(AWB 跨洋 WebSocket 桥)先试着重连续传 —— 流断
  // 大多是网络抖动,daemon 侧会话还活着,判成结束会白丢用户正在出的那一轮。
  function handleStreamClose(): void {
    connected = false;
    executionPlanMode = null;
    if (closed) return;
    if (!opts.reopen) {
      endStream();
      return;
    }
    void reconnect();
  }

  function reconnect(): Promise<SessionAttachResult | null> {
    if (!reconnectPromise) {
      reconnectPromise = performReconnect().then((result) => {
        reconnectPromise = null;
        // A new close may arrive between attach completion and this callback.
        return result && !closed && !connected ? reconnect() : result;
      });
    }
    return reconnectPromise;
  }

  async function performReconnect(): Promise<SessionAttachResult | null> {
    for (const delay of RECONNECT_BACKOFF_MS) {
      if (closed) return null;
      await sleep(delay);
      if (closed) return null;
      try {
        const next = await opts.reopen!();
        if (closed) {
          next.dispose();
          return null;
        }
        resubscribe(next);
        const sinceSeq = lastSeq ?? 0;
        const result = await client.request<SessionAttachResult>(
          METHODS.SESSION_ATTACH,
          { sessionId: opts.sessionId, sinceSeq },
          rpcOpts,
        );
        if (closed) return null;
        if (!result.alive || result.currentSeq < sinceSeq) break;
        if (client.isClosed()) continue;
        if (lastSeq === undefined || result.currentSeq >= lastSeq) {
          executionPlanMode = typeof result.executionPlanMode === 'boolean' ? result.executionPlanMode : null;
          lastSeq = result.currentSeq;
        }
        if (result.contextUsage) enqueueContextUsage(result.contextUsage);
        if (result.replayLossy) opts.onReplayLossy?.(result);
        connected = true;
        return result;
      } catch (error) {
        if (error instanceof RpcClientError && error.rpcError.code === 'SESSION_NOT_FOUND') break;
        // Retry an interrupted attach from the last event actually received.
      }
    }
    endStream();
    return null;
  }

  function enqueueContextUsage(snapshot: ContextUsageSnapshot): void {
    if (snapshot.revision <= latestContextUsageRevision) return;
    latestContextUsageRevision = snapshot.revision;
    messageQueue.push({
      seq: snapshot.observedAfterSeq,
      message: {
        type: 'x-cindy-context-usage',
        data: {
          revision: snapshot.revision,
          updatedAt: snapshot.updatedAt,
          usage: snapshot.usage,
        },
      },
    });
  }

  // Perform start or attach. 失败就按会话结束收尾再抛:已订阅的 close 回调若留着,
  // 调用方收掉这条连接时会被当成断线,配了 reopen 的链路还会拉起重连。
  try {
    if (opts.startParams) {
      const params: QueryStartParams = {
        sessionId: opts.sessionId,
        ...opts.startParams,
      };
      const result = await client.request<QueryStartResult>(METHODS.QUERY_START, params, rpcOpts);
      // Init/status notifications may already be newer than the start response.
      if (!closed && !client.isClosed() && lastSeq === undefined) {
        executionPlanMode = typeof result.executionPlanMode === 'boolean' ? result.executionPlanMode : null;
      }
    } else if (opts.attach) {
      const params = {
        sessionId: opts.sessionId,
        ...(opts.attach.sinceSeq !== undefined ? { sinceSeq: opts.attach.sinceSeq } : {}),
      };
      const result = await client.request<SessionAttachResult>(METHODS.SESSION_ATTACH, params, rpcOpts);
      if (!closed && !client.isClosed() && (lastSeq === undefined || result.currentSeq >= lastSeq)) {
        executionPlanMode = result.alive && typeof result.executionPlanMode === 'boolean'
          ? result.executionPlanMode : null;
        lastSeq = result.currentSeq;
      }
      if (result.contextUsage) {
        enqueueContextUsage(result.contextUsage);
      }
      if (result.replayLossy) opts.onReplayLossy?.(result);
      if (!result.alive) {
        closed = true;
        messageQueue.end();
      }
    }
    connected = !closed && !client.isClosed();
  } catch (err) {
    endStream();
    throw err;
  }

  async function send(message: unknown): Promise<void> {
    if (!closed && opts.reopen && (!connected || client.isClosed())) {
      const generation = interruptGeneration;
      await reconnect();
      if (generation !== interruptGeneration) return;
    }
    if (closed) throw new Error(`RemoteQuery(${opts.sessionId}) is closed`);

    const outgoing = opts.reopen && !readClaudeInputUuid(message) &&
      typeof message === 'object' && message !== null && (message as { type?: unknown }).type === 'user'
      ? { ...message, uuid: randomUUID() }
      : message;
    const inputUuid = readClaudeInputUuid(outgoing);
    const target = client;
    try {
      await target.request(METHODS.QUERY_SEND, { sessionId: opts.sessionId, message: outgoing }, rpcOpts);
    } catch (error) {
      if (error instanceof RpcClientError || !opts.reopen || !target.isClosed() || !inputUuid) throw error;
      // The request may have reached Claude. Reattach and verify its receipt without sending again.
      const result = await reconnect();
      if (result?.lastAcceptedInputUuid !== inputUuid) throw error;
    }
  }

  async function setModel(model?: string): Promise<void> {
    if (closed) throw new Error(`RemoteQuery(${opts.sessionId}) is closed`);
    await client.request(METHODS.QUERY_SET_MODEL, {
      sessionId: opts.sessionId,
      model: model ?? '',
    }, rpcOpts);
  }

  async function setPermissionMode(mode: string, hostPermissionMode?: string): Promise<void> {
    if (closed) throw new Error(`RemoteQuery(${opts.sessionId}) is closed`);
    await client.request(METHODS.QUERY_SET_PERMISSION_MODE, {
      sessionId: opts.sessionId,
      mode: mode === 'ask' ? 'default' : mode,
      ...(hostPermissionMode ? { hostPermissionMode } : {}),
    }, rpcOpts);
  }

  async function applyFlagSettings(settings: Record<string, unknown>): Promise<void> {
    if (closed) throw new Error(`RemoteQuery(${opts.sessionId}) is closed`);
    await client.request(METHODS.QUERY_APPLY_FLAG_SETTINGS, {
      sessionId: opts.sessionId,
      settings,
    }, rpcOpts);
  }

  async function getContextUsage(): Promise<unknown> {
    if (closed) throw new Error(`RemoteQuery(${opts.sessionId}) is closed`);
    return client.request(METHODS.QUERY_GET_CONTEXT_USAGE, {
      sessionId: opts.sessionId,
    }, contextUsageOpts);
  }

  async function interrupt(): Promise<void> {
    interruptGeneration += 1;
    if (closed) throw new Error(`RemoteQuery(${opts.sessionId}) is closed`);
    await client.request(METHODS.QUERY_INTERRUPT, {
      sessionId: opts.sessionId,
    }, rpcOpts);
  }

  async function stopTask(taskId: string): Promise<void> {
    if (closed) throw new Error(`RemoteQuery(${opts.sessionId}) is closed`);
    await client.request(METHODS.QUERY_STOP_TASK, {
      sessionId: opts.sessionId,
      taskId,
    }, rpcOpts);
  }

  async function rewindFiles(
    userUuid: string,
    rewindOpts?: { dryRun?: boolean },
  ): Promise<QueryRewindFilesResult> {
    if (closed) throw new Error(`RemoteQuery(${opts.sessionId}) is closed`);
    return client.request<QueryRewindFilesResult>(METHODS.QUERY_REWIND_FILES, {
      sessionId: opts.sessionId,
      userUuid,
      ...(rewindOpts?.dryRun === true ? { dryRun: true } : {}),
    }, rpcOpts);
  }

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    unsubscribe();
    unsubscribeClose();
    try {
      await client.request(METHODS.QUERY_CLOSE, {
        sessionId: opts.sessionId,
      }, rpcOpts);
    } catch {
      /* manager may be unreachable — best effort */
    }
    messageQueue.end();
  }

  async function detach(): Promise<void> {
    if (closed) return;
    closed = true;
    unsubscribe();
    unsubscribeClose();
    messageQueue.end();
  }

  return {
    sessionId: opts.sessionId,
    send,
    setModel,
    setPermissionMode,
    getExecutionPlanMode: () => closed || !connected || client.isClosed() ? null : executionPlanMode,
    applyFlagSettings,
    getContextUsage,
    interrupt,
    stopTask,
    rewindFiles,
    close,
    detach,
    [Symbol.asyncIterator]: async function* (): AsyncGenerator<unknown> {
      // live 事件直接透传 — 持久化由 desktop 的 message DB 收口(register.ts
      // onEvent → broadcaster)。RemoteQuery 不承担 cursor / prefill / ack 职责。
      // **MVP**:断开期间(dead session)的历史不恢复;基于 SDK jsonl 的
      // read-since-lineNo recovery 是 follow-up,尚未实现。
      for await (const evt of messageQueue) {
        yield evt.message;
      }
    },
  };
}
