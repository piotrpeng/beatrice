/**
 * Wire SessionRegistry methods into ManagerServer RPC handlers.
 *
 * Each query/* and session/* method on the wire maps 1:1 to a SessionRegistry
 * call. Errors thrown by the registry surface as RPC errors with .code field
 * (SESSION_NOT_FOUND / SESSION_ALREADY_EXISTS / SESSION_KILL_PENDING / SESSION_KILL_TIMEOUT / SDK_ERROR / INVALID_PARAMS).
 *
 * The attach lifecycle is handled here too — when a client attaches we install
 * a notify callback on the session that translates events into RpcNotification
 * messages and pushes them through the client's socket. On client disconnect
 * (socket close) we detach the callback from any session it had attached to.
 */
// Modified by the Kwork project.


import {
  METHODS,
  NOTIFICATIONS,
  SERVER_METHODS,
  mcpProxyDesktopTimeoutMs,
  mcpStreamDesktopTimeoutMs,
  type IssueSubmitParams,
  type IssueSubmitResult,
  type McpProxyParams,
  type McpProxyResult,
  type McpStreamParams,
  type McpStreamResult,
  type ClientReplacedNotification,
  type QueryContextUsageNotification,
  type QueryApplyFlagSettingsParams,
  type QueryCloseParams,
  type QueryEventNotification,
  type QueryGetContextUsageParams,
  type QueryInterruptParams,
  type QueryStopTaskParams,
  type QueryRewindFilesParams,
  type QueryRewindFilesResult,
  type QuerySendParams,
  type QuerySetModelParams,
  type QuerySetPermissionModeParams,
  type QueryStartParams,
  type QueryStartResult,
  type QueryToolGuard,
  type CallbackAttachParams,
  type CallbackAttachResult,
  type SessionAttachParams,
  type SessionAttachResult,
  type SessionClosedNotification,
  type SessionKillParams,
  type SessionListResult,
  type SessionQuotaStopParams,
  type SessionQuotaStopResult,
} from './protocol.js';
import { ManagerServer, type MethodHandler } from './server.js';
import {
  SessionRegistry,
  type AttachedNotify,
} from './session-registry.js';
import { encodeMessage } from './codec.js';
import { prepareRemoteClaudeEnv } from './remote-claude-env.js';


/**
 * Per-connection client context — tracks which sessions a given socket has
 * subscribed to so we can detach on close. We piggyback on net.Socket via a
 * Map keyed by socket identity (ManagerServer doesn't expose ctx publicly,
 * so we maintain our own).
 */
interface ClientSubscriptions {
  /** sessionId → notify callback we registered for this client. */
  bySession: Map<string, AttachedNotify>;
}

/**
 * daemon → desktop 的 submit_feedback 转发超时。三层关系必须保持:
 *   确认卡 9min (desktop HOST_CONFIRM_TIMEOUT_MS)
 *     < 本超时 9.5min
 *       < SDK 的 MCP 工具 deadline 10min
 * 中间这层短了, 用户还在编辑正文通道就先断;长了则外层 MCP 先超时,
 * 用户拿到的是通用超时而不是结构化的 CONFIRM_TIMEOUT。
 */
const ISSUE_SUBMIT_FORWARD_TIMEOUT_MS = 570_000;

import type { ClientCtx } from './server.js';

/**
 * 单条通知允许在 socket 上积压的字节上限。实时事件压过这条线说明客户端
 * 读不动了:直接断链,让它在重连后从 replay buffer 续上 —— 不能让慢消费者
 * 把 daemon 的内存和后面的控制帧一起拖住。
 */
export const MAX_NOTIFICATION_BACKLOG_BYTES = 16 * 1024 * 1024;

/** 通知只需要「写、等 drain、断链」这几件事;抽成最小接口方便单测换假 socket。 */
export interface NotificationSocket {
  readonly destroyed: boolean;
  readonly writableLength: number;
  write(chunk: string): boolean;
  destroy(): void;
  once(event: 'drain' | 'close' | 'error', listener: () => void): unknown;
  off(event: 'drain' | 'close' | 'error', listener: () => void): unknown;
}

/**
 * Build a notify callback bound to a specific ctx (so we can write
 * notifications back to the right socket). Stored on the session via
 * registry.attach so the consume loop can call it on each SDK event.
 *
 * 返回值里的 promise 只在「这一帧遇到背压」时出现:重放循环会 await 它,
 * 实时事件路径发完就丢(背压超上限由 writableLength 那道闸断链兜底)。
 * 同一时刻最多只有一个 drain waiter(promise 只会交给需要等的人),慢客户端
 * 连续积压时不会每帧挂一组监听器。
 */
export function createAttachedNotify(ctx: { socket: NotificationSocket }): AttachedNotify {
  const socket = ctx.socket;
  let drainWait: Promise<void> | null = null;

  /**
   * 等 drain(或断链)。close / error 也当 drain:断链时排队等着的重放循环
   * 必须退出,不能永远挂在一个不会到来的 drain 上。
   */
  const waitForDrain = (): Promise<void> => {
    if (drainWait) return drainWait;
    drainWait = new Promise<void>((resolve) => {
      const done = (): void => {
        socket.off('drain', done);
        socket.off('close', done);
        socket.off('error', done);
        drainWait = null;
        resolve();
      };
      socket.once('drain', done);
      socket.once('close', done);
      socket.once('error', done);
      // 写失败的同时 socket 已经被销毁(比如刚超 16 MiB 被本进程断掉):
      // 事件已经错过,别再等。
      if (socket.destroyed) done();
    });
    return drainWait;
  };

  return (kind: 'event' | 'contextUsage' | 'closed' | 'replaced', payload: unknown) => {
    if (socket.destroyed) return;
    if (socket.writableLength > MAX_NOTIFICATION_BACKLOG_BYTES) {
      socket.destroy();
      return;
    }
    const method =
      kind === 'event'
        ? NOTIFICATIONS.QUERY_EVENT
        : kind === 'contextUsage'
          ? NOTIFICATIONS.QUERY_CONTEXT_USAGE
          : kind === 'closed'
            ? NOTIFICATIONS.SESSION_CLOSED
            : NOTIFICATIONS.CLIENT_REPLACED;
    try {
      const line = encodeMessage({
        type: 'notification',
        method,
        params: payload as
          | QueryEventNotification
          | QueryContextUsageNotification
          | SessionClosedNotification
          | ClientReplacedNotification,
      });
      // socket.write 返回 false 表示内部缓冲已过 highWaterMark —— 先别写下一帧。
      // 照 awb/httpClient.ts 的上传背压写法,等 drain 再继续。
      if (!socket.write(line)) return waitForDrain();
      return;
    } catch {
      /* socket gone — registry.detachAll cleans up on disconnect */
      return;
    }
  };
}

/**
 * Install handlers + return utilities for cross-layer wiring.
 * Idempotent within a server instance — calling twice is supported (just overrides handlers).
 */
export function wireSdkHandlers(server: ManagerServer, registry: SessionRegistry): {
  getAttachedClientCtx: (sessionId: string) => ClientCtx | undefined;
  onClientDisconnected: (ctx: ClientCtx) => void;
  waitForClientAttach: (sessionId: string, timeoutMs: number) => Promise<ClientCtx | undefined>;
} {
  // Track per-socket subscriptions. We use the server context's `socket` as the
  // map key (referenced via the ctx the handler receives).
  const subscriptionsByCtx = new WeakMap<object, ClientSubscriptions>();
  // Track which ClientCtx is currently attached to each session (for reverse-request routing).
  const attachedCtxBySession = new Map<string, ClientCtx>();
  // Resolvers waiting for a (re)attach on a given session — see waitForClientAttach.
  const attachWaitersBySession = new Map<string, Set<(ctx: ClientCtx) => void>>();

  function resolveAttachedCtx(sessionId: string): ClientCtx | undefined {
    const ctx = attachedCtxBySession.get(sessionId);
    if (ctx && ctx.socket.destroyed) {
      attachedCtxBySession.delete(sessionId);
      return undefined;
    }
    return ctx;
  }

  function notifyAttachWaiters(sessionId: string, ctx: ClientCtx): void {
    const waiters = attachWaitersBySession.get(sessionId);
    if (!waiters || waiters.size === 0) return;
    attachWaitersBySession.delete(sessionId);
    for (const resolve of waiters) resolve(ctx);
  }

  /**
   * 等一次(重新)attach,而不是在桥接抖动的瞬间就判定"没有客户端"。
   * ECONNRESET/重连期间 cc-mgr 一时找不到 attached client 是常态(见
   * session-registry.ts DEFAULT_BUFFER_CAPACITY 注释里同一条跨洋桥重连的
   * 最坏耗时),给够宽限期让 desktop 重连追上再判定,审批确认才不会被
   * 静默 deny。
   */
  function waitForClientAttach(sessionId: string, timeoutMs: number): Promise<ClientCtx | undefined> {
    const existing = resolveAttachedCtx(sessionId);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      let settled = false;
      const onAttach = (ctx: ClientCtx): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ctx);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const waiters = attachWaitersBySession.get(sessionId);
        if (waiters) {
          waiters.delete(onAttach);
          if (waiters.size === 0) attachWaitersBySession.delete(sessionId);
        }
        resolve(undefined);
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      let waiters = attachWaitersBySession.get(sessionId);
      if (!waiters) {
        waiters = new Set();
        attachWaitersBySession.set(sessionId, waiters);
      }
      waiters.add(onAttach);
    });
  }

  function getSubs(ctx: object): ClientSubscriptions {
    let subs = subscriptionsByCtx.get(ctx);
    if (!subs) {
      subs = { bySession: new Map() };
      subscriptionsByCtx.set(ctx, subs);
    }
    return subs;
  }

  /* ----------------------------- query/start ----------------------------- */
  const queryStart: MethodHandler = async (params, ctx) => {
    const p = (params ?? {}) as Partial<QueryStartParams>;
    if (p.awbSessionId !== undefined) requireString(p.awbSessionId, 'awbSessionId');
    requireString(p.sessionId, 'sessionId');
    requireString(p.cwd, 'cwd');
    requireString(p.model, 'model');
    if (typeof p.env !== 'object' || p.env === null) {
      throwInvalid('env must be an object');
    }
    // Reject in-process MCP configs at the protocol boundary (instance != serializable)
    if (p.mcpServers) {
      for (const [name, cfg] of Object.entries(p.mcpServers)) {
        if (typeof cfg === 'object' && cfg !== null && 'instance' in (cfg as object)) {
          throwInvalid(`mcpServers[${name}]: in-process 'instance' transport not supported in remote mode`);
        }
      }
    }
    if (p.interactive !== undefined && typeof p.interactive !== 'boolean') {
      throwInvalid('interactive must be a boolean');
    }
    const toolGuards = validateToolGuards(p.toolGuards);
    const mcpSkipApprovalTools = validateToolNameList(p.mcpSkipApprovalTools, 'mcpSkipApprovalTools');
    const mcpAskModeTools = validateToolNameList(p.mcpAskModeTools, 'mcpAskModeTools');
    try {
      const session = registry.create({
        sessionId: p.sessionId!,
        ...(p.awbSessionId ? { awbSessionId: p.awbSessionId } : {}),
        cwd: p.cwd!,
        model: p.model!,
        env: prepareRemoteClaudeEnv(p.env as Record<string, string>),
        ...(p.mcpServers ? { mcpServers: p.mcpServers } : {}),
        ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}),
        ...(p.hostPermissionMode ? { hostPermissionMode: p.hostPermissionMode } : {}),
        ...(p.interactive !== undefined ? { interactive: p.interactive } : {}),
        ...(p.systemPrompt !== undefined ? { systemPrompt: p.systemPrompt } : {}),
        ...(p.additionalDirectories ? { additionalDirectories: p.additionalDirectories } : {}),
        ...(p.allowedTools ? { allowedTools: p.allowedTools } : {}),
        ...(p.disallowedTools ? { disallowedTools: p.disallowedTools } : {}),
        ...(mcpSkipApprovalTools ? { mcpSkipApprovalTools } : {}),
        ...(mcpAskModeTools ? { mcpAskModeTools } : {}),
        ...(p.tools !== undefined ? { tools: p.tools } : {}),
        ...(toolGuards ? { toolGuards } : {}),
        ...(p.captureFileChanges ? { captureFileChanges: true } : {}),
        ...(p.resumeSdkSessionId ? { resumeSdkSessionId: p.resumeSdkSessionId } : {}),
        ...(() => {
          const extraOptions = {
            ...(p.extraOptions ?? {}),
            ...(p.enableFileCheckpointing ? { enableFileCheckpointing: true } : {}),
            ...(p.resumeSessionAt ? { resumeSessionAt: p.resumeSessionAt } : {}),
            ...(p.forkSession ? { forkSession: true } : {}),
          };
          return Object.keys(extraOptions).length > 0 ? { extraOptions } : {};
        })(),
      });
      // Auto-attach this client on start (typical flow — caller is the same
      // client that will consume events).
      // **sinceSeq: 0** 必须传: registry.create() 已经 spawn 了 SDK consume loop,
      // SDK 在 create() 返回到这里 attach() 之间可能已 emit initial system event
      // (含 sdk session_id metadata 等), 那条事件 已进 ring buffer。不传 sinceSeq
      // 会跳过 replay → client 永远拿不到 initial event, 历史 session_id 也丢。
      const notify = createAttachedNotify(ctx);
      await registry.attach(session.sessionId, notify, { sinceSeq: 0 });
      getSubs(ctx as never).bySession.set(session.sessionId, notify);
      attachedCtxBySession.set(session.sessionId, ctx as unknown as ClientCtx);
      notifyAttachWaiters(session.sessionId, ctx as unknown as ClientCtx);
      const result: QueryStartResult = {
        sessionId: session.sessionId,
        executionPlanMode: registry.getExecutionPlanMode(session.sessionId),
        ...(session.sdkSessionId ? { sdkSessionId: session.sdkSessionId } : {}),
      };
      return result;
    } catch (err) {
      throw mapRegistryError(err);
    }
  };

  /* ----------------------------- query/send ----------------------------- */
  const querySend: MethodHandler = async (params) => {
    const p = (params ?? {}) as Partial<QuerySendParams>;
    requireString(p.sessionId, 'sessionId');
    if (p.message === undefined) throwInvalid('message is required');
    try {
      registry.sendMessage(p.sessionId!, p.message);
      return { ok: true };
    } catch (err) {
      throw mapRegistryError(err);
    }
  };

  /* ----------------------------- query/setModel ----------------------------- */
  const querySetModel: MethodHandler = async (params) => {
    const p = (params ?? {}) as Partial<QuerySetModelParams>;
    requireString(p.sessionId, 'sessionId');
    requireString(p.model, 'model');
    try {
      await registry.setModel(p.sessionId!, p.model!);
      return { ok: true };
    } catch (err) {
      throw mapRegistryError(err);
    }
  };

  /* ----------------------------- query/setPermissionMode ----------------------------- */
  const querySetPermissionMode: MethodHandler = async (params) => {
    const p = (params ?? {}) as Partial<QuerySetPermissionModeParams>;
    requireString(p.sessionId, 'sessionId');
    requireString(p.mode, 'mode');
    try {
      await registry.setPermissionMode(p.sessionId!, p.mode!, p.hostPermissionMode);
      return { ok: true };
    } catch (err) {
      throw mapRegistryError(err);
    }
  };

  /* ----------------------------- query/applyFlagSettings ----------------------------- */
  const queryApplyFlagSettings: MethodHandler = async (params) => {
    const p = (params ?? {}) as Partial<QueryApplyFlagSettingsParams>;
    requireString(p.sessionId, 'sessionId');
    if (typeof p.settings !== 'object' || p.settings === null) {
      throwInvalid('settings must be an object');
    }
    try {
      await registry.applyFlagSettings(p.sessionId!, p.settings as Record<string, unknown>);
      return { ok: true };
    } catch (err) {
      throw mapRegistryError(err);
    }
  };

  /* ----------------------------- query/getContextUsage ----------------------------- */
  const queryGetContextUsage: MethodHandler = async (params) => {
    const p = (params ?? {}) as Partial<QueryGetContextUsageParams>;
    requireString(p.sessionId, 'sessionId');
    try {
      return await registry.getContextUsage(p.sessionId!);
    } catch (err) {
      throw mapRegistryError(err);
    }
  };

  /* ----------------------------- query/interrupt ----------------------------- */
  const queryInterrupt: MethodHandler = async (params) => {
    const p = (params ?? {}) as Partial<QueryInterruptParams>;
    requireString(p.sessionId, 'sessionId');
    try {
      await registry.interrupt(p.sessionId!);
      return { ok: true };
    } catch (err) {
      throw mapRegistryError(err);
    }
  };

  /* ----------------------------- query/stopTask ----------------------------- */
  const queryStopTask: MethodHandler = async (params) => {
    const p = (params ?? {}) as Partial<QueryStopTaskParams>;
    requireString(p.sessionId, 'sessionId');
    requireString(p.taskId, 'taskId');
    try {
      await registry.stopTask(p.sessionId!, p.taskId!);
      return { ok: true };
    } catch (err) {
      throw mapRegistryError(err);
    }
  };

  /* ----------------------------- query/rewindFiles ----------------------------- */
  const queryRewindFiles: MethodHandler = async (params) => {
    const p = (params ?? {}) as Partial<QueryRewindFilesParams>;
    requireString(p.sessionId, 'sessionId');
    requireString(p.userUuid, 'userUuid');
    try {
      const result: QueryRewindFilesResult = await registry.rewindFiles(p.sessionId!, p.userUuid!, {
        dryRun: p.dryRun === true,
      });
      return result;
    } catch (err) {
      throw mapRegistryError(err);
    }
  };

  /* ----------------------------- query/close ----------------------------- */
  const queryClose: MethodHandler = async (params, ctx) => {
    const p = (params ?? {}) as Partial<QueryCloseParams>;
    requireString(p.sessionId, 'sessionId');
    await registry.close(p.sessionId!);
    // Detach any subscription this client had on this session.
    const subs = getSubs(ctx as never);
    const notify = subs.bySession.get(p.sessionId!);
    if (notify) {
      registry.detachIfCurrent(p.sessionId!, notify);
      subs.bySession.delete(p.sessionId!);
    }
    attachedCtxBySession.delete(p.sessionId!);
    return { ok: true };
  };

  /* ----------------------------- session/attach ----------------------------- */
  const sessionAttach: MethodHandler = async (params, ctx) => {
    const p = (params ?? {}) as Partial<SessionAttachParams>;
    if (p.awbSessionId !== undefined) requireString(p.awbSessionId, 'awbSessionId');
    requireString(p.sessionId, 'sessionId');
    if (p.sinceSeq !== undefined && (!Number.isSafeInteger(p.sinceSeq) || p.sinceSeq < 0)) {
      throwInvalid('sinceSeq must be a non-negative integer');
    }
    try {
      // Reject any in-flight approval requests bound to the old ctx before replacing.
      const oldCtx = attachedCtxBySession.get(p.sessionId!);
      if (oldCtx && oldCtx !== ctx) {
        server.rejectPendingForCtx(oldCtx);
      }
      const notify = createAttachedNotify(ctx);
      const r = await registry.attach(p.sessionId!, notify, {
        ...(p.awbSessionId ? { awbSessionId: p.awbSessionId } : {}),
        ...(p.sinceSeq !== undefined ? { sinceSeq: p.sinceSeq } : {}),
      });
      getSubs(ctx as never).bySession.set(p.sessionId!, notify);
      attachedCtxBySession.set(p.sessionId!, ctx as unknown as ClientCtx);
      notifyAttachWaiters(p.sessionId!, ctx as unknown as ClientCtx);
      const result: SessionAttachResult = {
        sessionId: p.sessionId!,
        currentSeq: r.currentSeq,
        alive: r.alive,
        replayLossy: r.replayLossy,
        lastAcceptedInputUuid: r.lastAcceptedInputUuid,
        executionPlanMode: r.executionPlanMode,
        ...(r.contextUsage ? { contextUsage: r.contextUsage } : {}),
      };
      return result;
    } catch (err) {
      throw mapRegistryError(err);
    }
  };

  /* ---------------------------- callback/attach ---------------------------- */
  /**
   * 只登记回连路由 —— agent 不跑在本 daemon 上的会话(当前:codex)走这条。
   *
   * 与 session/attach 的区别是它**不碰 registry**:那边要求先有 query/start 建出
   * 的 SDK 会话, 而 codex 的 thread 在官方 app-server 里, 本 daemon 名下查无此人。
   * 但节点上的回连型 bundle 只认 CC_MGR_SOCK, 连的仍是本 socket, 所以 daemon 还
   * 是要能按 sessionId 找到桌面 —— 这里补的就是这一条路由。
   *
   * 不发 query 事件、不订阅、不 replay。断开即失效(onClientDisconnected 清路由)。
   */
  const callbackAttach: MethodHandler = async (params, ctx) => {
    const p = (params ?? {}) as Partial<CallbackAttachParams>;
    requireString(p.sessionId, 'sessionId');
    const env = registry.buildCallbackEnv(p.sessionId!);
    if (!env) {
      // socket 路径都没有, 给了 env 也是错的坐标。明确失败, 让桌面别下发那些 bundle。
      throw Object.assign(new Error('cc-mgr socket path not configured'), {
        code: 'INVALID_PARAMS',
      });
    }
    const oldCtx = attachedCtxBySession.get(p.sessionId!);
    if (oldCtx && oldCtx !== ctx) server.rejectPendingForCtx(oldCtx);
    attachedCtxBySession.set(p.sessionId!, ctx as unknown as ClientCtx);
    notifyAttachWaiters(p.sessionId!, ctx as unknown as ClientCtx);
    return { env } satisfies CallbackAttachResult;
  };

  /* ----------------------------- session/list ----------------------------- */
  const sessionList: MethodHandler = async () => {
    const result: SessionListResult = { sessions: registry.list() };
    return result;
  };

  /* ----------------------------- session/kill ----------------------------- */
  const sessionKill: MethodHandler = async (params) => {
    const p = (params ?? {}) as Partial<SessionKillParams>;
    requireString(p.sessionId, 'sessionId');
    await registry.kill(p.sessionId!);
    attachedCtxBySession.delete(p.sessionId!);
    return { ok: true };
  };

  /* --------------------------- session/quotaStop --------------------------- */
  const sessionQuotaStop: MethodHandler = async (params) => {
    const p = (params ?? {}) as Partial<SessionQuotaStopParams>;
    requireString(p.sessionId, 'sessionId');
    requireString(p.message, 'message');
    const resetAt = typeof p.resetAt === 'number' && Number.isFinite(p.resetAt) ? p.resetAt : null;
    try {
      const stopped = await registry.quotaStop(p.sessionId!, { message: p.message!, resetAt });
      return { stopped } satisfies SessionQuotaStopResult;
    } catch (err) {
      throw mapRegistryError(err);
    }
  };

  server.setHandler(METHODS.QUERY_START, queryStart);
  server.setHandler(METHODS.QUERY_SEND, querySend);
  server.setHandler(METHODS.QUERY_SET_MODEL, querySetModel);
  server.setHandler(METHODS.QUERY_SET_PERMISSION_MODE, querySetPermissionMode);
  server.setHandler(METHODS.QUERY_APPLY_FLAG_SETTINGS, queryApplyFlagSettings);
  server.setHandler(METHODS.QUERY_GET_CONTEXT_USAGE, queryGetContextUsage);
  server.setHandler(METHODS.QUERY_INTERRUPT, queryInterrupt);
  server.setHandler(METHODS.QUERY_STOP_TASK, queryStopTask);
  server.setHandler(METHODS.QUERY_REWIND_FILES, queryRewindFiles);
  server.setHandler(METHODS.QUERY_CLOSE, queryClose);
  server.setHandler(METHODS.SESSION_ATTACH, sessionAttach);
  server.setHandler(METHODS.CALLBACK_ATTACH, callbackAttach);

  /* ------------------ 回连型 bundle → daemon → desktop 转发 ------------------ */
  // 调用方是节点上的 bundle(另一条连到本 socket 的连接), 不是 desktop。daemon
  // 只按 sessionId 找到 attached desktop 并原样转发, 不读也不改 payload ——
  // 确认卡、浏览器、屏幕、记忆都只存在于用户那台电脑上, 节点执行不了。
  //
  // 两个引擎共用这一份:Claude 的路由来自 query/start 的自动 attach, codex 的
  // 来自 callback/attach。转发逻辑不该按引擎分叉。
  const forwardToDesktop = async <R>(
    sessionId: string,
    method: string,
    params: unknown,
    timeoutMs: number,
    unavailableMessage: string,
  ): Promise<R | { ok: false; errorCode: string; message: string }> => {
    const ctx = attachedCtxBySession.get(sessionId);
    if (!ctx || ctx.socket.destroyed) {
      // 桌面没连上(还没 attach / 已断线)。不挂起等一个不会来的响应, 直接给
      // 结构化失败, 由模型如实转告用户。
      return { ok: false, errorCode: 'HOST_NOT_READY', message: unavailableMessage };
    }
    try {
      return await server.sendRequest<R>(ctx, method, params, { timeoutMs });
    } catch (err) {
      const message = (err as Error)?.message ?? `${method} forward failed`;
      return { ok: false, errorCode: 'HOST_NOT_READY', message };
    }
  };

  server.setHandler(METHODS.ISSUE_SUBMIT, async (params): Promise<IssueSubmitResult> => {
    const p = (params ?? {}) as Partial<IssueSubmitParams>;
    const sessionId = typeof p.sessionId === 'string' ? p.sessionId : '';
    if (!sessionId) {
      return { ok: false, errorCode: 'HOST_NOT_READY', message: 'issue/submit missing sessionId' };
    }
    return (await forwardToDesktop<IssueSubmitResult>(
      sessionId,
      SERVER_METHODS.ISSUE_SUBMIT,
      {
        sessionId,
        title: String(p.title ?? ''),
        body: String(p.body ?? ''),
        type: p.type === 'feature' ? 'feature' : 'bug',
        includeRelatedLogs: p.includeRelatedLogs === true,
      } satisfies IssueSubmitParams,
      ISSUE_SUBMIT_FORWARD_TIMEOUT_MS,
      'Kwork 桌面端未连接到本会话,无法弹出提交确认卡片。',
    )) as IssueSubmitResult;
  });

  server.setHandler(METHODS.MCP_PROXY, async (params): Promise<McpProxyResult> => {
    const p = (params ?? {}) as Partial<McpProxyParams>;
    const sessionId = typeof p.sessionId === 'string' ? p.sessionId : '';
    const mcpServer = typeof p.server === 'string' ? p.server : '';
    const op = p.op === 'listTools' || p.op === 'callTool' ? p.op : null;
    if (!sessionId || !mcpServer || !op) {
      return {
        ok: false,
        errorCode: 'HOST_NOT_READY',
        message: 'mcpProxy/call missing sessionId / server / op',
      };
    }
    return (await forwardToDesktop<McpProxyResult>(
      sessionId,
      SERVER_METHODS.MCP_PROXY,
      { sessionId, server: mcpServer, op, params: p.params } satisfies McpProxyParams,
      mcpProxyDesktopTimeoutMs(op),
      'Kwork 桌面端未连接到本会话,无法操作你电脑上的浏览器。',
    )) as McpProxyResult;
  });
  server.setHandler(METHODS.MCP_STREAM, async (params): Promise<McpStreamResult> => {
    const p = (params ?? {}) as Partial<McpStreamParams>;
    const sessionId = typeof p.sessionId === 'string' ? p.sessionId : '';
    const mcpServer = typeof p.server === 'string' ? p.server : '';
    const op = p.op === 'push' || p.op === 'pull' ? p.op : null;
    if (!sessionId || !mcpServer || !op) {
      return {
        ok: false,
        errorCode: 'HOST_NOT_READY',
        message: 'mcpStream/call missing sessionId / server / op',
      };
    }
    return (await forwardToDesktop<McpStreamResult>(
      sessionId,
      SERVER_METHODS.MCP_STREAM,
      { sessionId, server: mcpServer, op, ...(p.line !== undefined ? { line: p.line } : {}) } satisfies McpStreamParams,
      mcpStreamDesktopTimeoutMs(op),
      'Kwork 桌面端未连接到本会话,无法操作你配置的本机 MCP。',
    )) as McpStreamResult;
  });
  server.setHandler(METHODS.SESSION_LIST, sessionList);
  server.setHandler(METHODS.SESSION_KILL, sessionKill);
  server.setHandler(METHODS.SESSION_QUOTA_STOP, sessionQuotaStop);

  return {
    getAttachedClientCtx: resolveAttachedCtx,
    onClientDisconnected: (ctx: ClientCtx) => {
      for (const [sid, c] of attachedCtxBySession) {
        if (c === ctx) attachedCtxBySession.delete(sid);
      }
    },
    waitForClientAttach,
  };
}

/* ============================== helpers ============================== */

function requireString(v: unknown, field: string): asserts v is string {
  if (typeof v !== 'string' || v.length === 0) {
    throwInvalid(`${field} must be a non-empty string`);
  }
}

function validateToolNameList(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.length === 0)) {
    throwInvalid(`${field} must be an array of non-empty strings`);
  }
  return [...value];
}

function validateToolGuards(value: unknown): QueryToolGuard[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throwInvalid('toolGuards must be an array');
  return value.map((raw, index) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throwInvalid(`toolGuards[${index}] must be an object`);
    }
    const guard = raw as Record<string, unknown>;
    requireString(guard.toolNamePrefix, `toolGuards[${index}].toolNamePrefix`);
    if (guard.toolNamePrefix.trim().length === 0) {
      throwInvalid(`toolGuards[${index}].toolNamePrefix must not be whitespace-only`);
    }
    if (guard.sourceServerId !== undefined) {
      requireString(guard.sourceServerId, `toolGuards[${index}].sourceServerId`);
      if (guard.sourceServerId.trim().length === 0) {
        throwInvalid(`toolGuards[${index}].sourceServerId must not be whitespace-only`);
      }
    }
    if (
      guard.invocation !== 'auto' &&
      guard.invocation !== 'explicit-only' &&
      guard.invocation !== 'disabled' &&
      guard.invocation !== 'root-only'
    ) {
      throwInvalid(
        `toolGuards[${index}].invocation must be auto, explicit-only, disabled, or root-only`,
      );
    }
    if (
      guard.explicitSelectors !== undefined &&
      (!Array.isArray(guard.explicitSelectors) ||
        guard.explicitSelectors.some(
          (selector) =>
            typeof selector !== 'string' ||
            (!selector.trim().startsWith('$') && !selector.trim().startsWith('/')),
        ))
    ) {
      throwInvalid(
        `toolGuards[${index}].explicitSelectors must contain only $ or / command tokens`,
      );
    }
    if (
      guard.denialMessage !== undefined &&
      typeof guard.denialMessage !== 'string'
    ) {
      throwInvalid(`toolGuards[${index}].denialMessage must be a string`);
    }
    const toolNamePrefix = guard.toolNamePrefix.trim();
    const sourceServerId = guard.sourceServerId?.trim();
    const validToolName = guard.invocation === 'root-only'
      ? toolNamePrefix === 'AskUserQuestion'
        || /^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/.test(toolNamePrefix)
      : /^mcp__[A-Za-z0-9_-]+__$/.test(toolNamePrefix);
    if (!validToolName) {
      throwInvalid(
        `toolGuards[${index}].toolNamePrefix must be a normalized Claude MCP tool ${guard.invocation === 'root-only' ? 'name' : 'prefix'}`,
      );
    }
    return {
      toolNamePrefix,
      ...(sourceServerId ? { sourceServerId } : {}),
      invocation: guard.invocation,
      ...(guard.explicitSelectors
        ? { explicitSelectors: [...guard.explicitSelectors] as string[] }
        : {}),
      ...(guard.denialMessage ? { denialMessage: guard.denialMessage } : {}),
    };
  });
}

interface ThrowableInvalid extends Error {
  code: 'INVALID_PARAMS';
}

function throwInvalid(message: string): never {
  const err = new Error(message) as ThrowableInvalid;
  err.code = 'INVALID_PARAMS';
  throw err;
}

/**
 * Map registry errors (.code) to RPC errors (.code). Anything without a
 * recognized code is re-thrown as INTERNAL.
 */
function mapRegistryError(err: unknown): Error {
  const e = err as { code?: string; message?: string };
  const code =
    e.code === 'SESSION_NOT_FOUND' ||
    e.code === 'SESSION_ALREADY_EXISTS' ||
    e.code === 'SESSION_KILL_PENDING' ||
    e.code === 'SESSION_KILL_TIMEOUT' ||
    e.code === 'SDK_ERROR' ||
    e.code === 'INVALID_PARAMS'
      ? e.code
      : 'SDK_ERROR';
  const out = new Error(e.message ?? 'unknown error') as Error & { code: string };
  out.code = code;
  return out;
}
