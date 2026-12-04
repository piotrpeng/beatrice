// Modified by the Kwork project.
import {
  formatAgentMessage,
  formatOrcaCommunicationMessage,
} from '@cindy/orca-workflow';
import type { AgentKind, SessionSendOptions, SessionSendResult, UserMessage } from '@cindy/maker-core';

import type {
  AgentInputCreateOpts,
  AgentInputQueuedMessage,
  AgentInputSerializedFile,
} from '../../shared/agentInputQueue.js';
import { createLogger } from '../logger.js';
import { createHostSendFailure } from '../maker-host/send-outcome.js';
import type {
  CollabDispatchFailureOutcome,
  CollabDispatchQueuedOutcome,
  CollabDispatchSuccessOutcome,
  CollabDirectDispatchResult,
} from './collabSendOutcome.js';
import { resolveCollabDispatchResult } from './collabSendOutcome.js';
import type {
  AgentInputSendOpts,
  AgentInputSendResult,
  ControlSteerOutcome,
} from './agent-input-coordinator.js';
import { runAcceptedCallback, runAcceptedRollback } from './acceptedCallbackRunner.js';

const defaultLog = createLogger('maker-ipc');

type OrcaInterAgentDispatchMode = 'dispatched' | 'queued' | 'steered';

/** A late report is valid only against the sending Worker's current team and session. */
export function assertLiveOrcaReportOwner(
  targetLeadSessionId: string,
  activeTeamId: string | undefined,
  link: { leadSessionId: string; teamId: string } | null,
  workerSessionStatus: string | null | undefined,
): void {
  if (!activeTeamId || !link || link.leadSessionId !== targetLeadSessionId ||
      link.teamId !== activeTeamId || workerSessionStatus !== 'active') {
    throw new Error('Worker report no longer belongs to this Lead');
  }
}

/** 请求插话但消息进了队列的原因；目标空闲直发时没有原因。 */
export type OrcaSteerFallbackReason = 'STEER_UNSUPPORTED' | 'INPUT_BOUNDARY_BUSY' | 'STEER_UNCERTAIN';

/** Orca lead/worker 派发结果，保留底层 dispatch outcome 供 MCP/IPC 区分排队、直发和失败根因。 */
export type DispatchOrcaInterAgentMessageResult =
  | {
      ok: true;
      mode: OrcaInterAgentDispatchMode;
      clientId: string;
      dispatchOutcome: CollabDispatchSuccessOutcome | CollabDispatchQueuedOutcome;
      targetTitle?: string | null;
      targetLastUserSendAt?: string | null;
      steerFallbackReason?: OrcaSteerFallbackReason;
    }
  | {
      ok: false;
      dispatchOutcome: CollabDispatchFailureOutcome;
    };

/** Orca 消息的发送方类型，决定持久化协议和 agent 可见提示头。 */
export type OrcaInterAgentMessageSource = 'lead' | 'worker';

/** 一次 lead/worker 间消息派发请求，accepted 回调用于把业务副作用绑定到真正派发边界。 */
export interface DispatchOrcaInterAgentMessageParams {
  targetSessionId: string;
  rawContent: string;
  source: OrcaInterAgentMessageSource;
  senderLabel: string;
  workerId?: string;
  autoBridgeFailure?: boolean;
  reportDispatchId?: string;
  /** 发送方显式选择；缺省排队。steer 只在目标正在运行时插进当前 turn。 */
  delivery?: 'queue' | 'steer';
  imagePaths?: string[];
  onAccepted?: () => void | Promise<void>;
  onAcceptedRollback?: () => void | Promise<void>;
  onAcceptedCommit?: () => void | Promise<void>;
  meta: {
    source: string;
    context: string;
  };
}

/** Orca dispatcher 只依赖 maker-core session 的最小发送接口，避免绑定完整 Maker 实例。 */
interface PersistedUserMessageSession {
  id: string;
  agentKind?: AgentKind;
  isTurnRunning?: () => boolean;
  getTurnGeneration?: () => number;
  capabilities?: { sameTurnSteer: { supported: boolean } };
  send: (
    message: UserMessage,
    opts?: SessionSendOptions,
  ) => Promise<SessionSendResult>;
}

/** 判断目标 session 是否可投递所需的最小 DB 快照。 */
export interface OrcaInterAgentSessionRowSnapshot {
  title: string | null;
  status: string | null;
  userSendAt: string | number | Date | null;
  remoteHostId?: string | null;
}

/** register.ts 现有 sendToSessionInternal 的窄结果形状，Orca dispatcher 只消费派发语义。 */
export type OrcaInterAgentSendToSessionInternalResult =
  | {
      ok: true;
      targetSessionId: string;
      agentKind: AgentKind;
      wakeKind: 'resumed' | 'already-active' | 'created' | 'queued';
      targetTitle: string | null;
      targetLastUserSendAt: string | null;
      /** create + useWorktree 专用回传;dispatcher 恒走 jump(必传 targetSessionId),不消费。 */
      worktreePath?: string | null;
    }
  | {
      ok: false;
      errorCode:
        | 'INVALID_ARGS'
        | 'NOT_FOUND'
        | 'ARCHIVED'
        | 'DELETED'
        | 'BUSY'
        | 'AGENT_NOT_READY'
        | 'UNSUPPORTED_CAPABILITY'
        // create 显式执行配置专用;dispatcher 恒走 jump,仅镜像共用函数的联合形状。
        | 'BUDGET_MODEL_REQUIRES_API_MODE'
        | 'PROVIDER_ROUTE_UNAVAILABLE'
        | 'LEAD_NOT_SUPPORTED'
        // create + useWorktree 专用;dispatcher 恒走 jump,不会收到,仅为镜像 register.ts 联合形状。
        | 'WORKTREE_UNAVAILABLE'
        | 'INTERNAL';
      message: string;
    };

/** 通过既有 sendToSessionInternal 重建或排队目标 session 时传入的最小参数。 */
export interface OrcaInterAgentSendToSessionInternalParams {
  targetSessionId: string;
  message: string;
  persistedContent: string;
  clientId: string;
  onAccepted?: () => void | Promise<void>;
  onAcceptedRollback?: () => void | Promise<void>;
  onAcceptedCommit?: () => void | Promise<void>;
  origin?: AgentInputQueuedMessage['origin'];
  resumeWithStoredPermissionMode?: boolean;
}

/** Orca dispatcher 内部日志接口，保持测试和宿主 logger 可替换。 */
export interface OrcaInterAgentDispatcherLogger {
  info: (message: string, meta?: Record<string, unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
}

/** Orca dispatcher 的 I/O 边界，register.ts 只负责注入 DB、Maker、queue 和 role 解析能力。 */
export interface OrcaInterAgentImageAttachment {
  path: string;
  name: string;
  ext: string;
  size: number;
  mimeType: string;
}

export interface OrcaInterAgentDispatcherDeps<TSessionMeta> {
  createId: () => string;
  getSessionMeta: (sessionId: string) => Promise<TSessionMeta | null>;
  getSessionRowSnapshot: (sessionId: string) => Promise<OrcaInterAgentSessionRowSnapshot | null>;
  getLiveSession: (sessionId: string) => PersistedUserMessageSession | null | undefined;
  directWorkerRecovery?: {
    getInputAbortSignal(sessionId: string): AbortSignal;
    rememberDirectWorkerInput(runtime: object, generation: number, item: AgentInputQueuedMessage, signal: AbortSignal): () => void;
  };
  shouldQueueNewTurn: (sessionId: string) => boolean;
  /** Uses the input coordinator's steer guards and preserves uncertain-delivery ownership. */
  steerControlInput?: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    expectedTurn: { session: object; turnGeneration: number },
  ) => Promise<ControlSteerOutcome>;
  hasSendToSessionLock: (sessionId: string) => boolean;
  buildCreateOptsForQueuedSession: (
    sessionId: string,
    meta: TSessionMeta,
  ) => Promise<AgentInputCreateOpts>;
  hydrateActiveOrcaSession?: (sessionId: string, meta: TSessionMeta) => Promise<void>;
  ensureQueueRestored?: (sessionId: string) => Promise<boolean>;
  reserveNextInput?: (sessionId: string, item: AgentInputQueuedMessage) => void;
  enqueueQueuedMessage: (sessionId: string, item: AgentInputQueuedMessage) => void | Promise<void>;
  sendToSessionInternal: (
    params: OrcaInterAgentSendToSessionInternalParams,
  ) => Promise<OrcaInterAgentSendToSessionInternalResult>;
  createDbMessage: (
    sessionId: string,
    message: { clientId: string; role: 'user'; content: string; agentMeta?: { origin: AgentInputQueuedMessage['origin'] } },
  ) => Promise<unknown>;
  beginDirectTurnChangeSet: (sessionId: string, clientId: string) => Promise<void>;
  abortDirectTurnChangeSet: (sessionId: string) => void;
  resolveWorkerSenderLabel: (workerId: string, fallback: string) => Promise<string>;
  isSessionRunningError: (err: unknown) => boolean;
  validateImageAttachments?: (
    paths: string[],
  ) => Promise<{ ok: true; images: OrcaInterAgentImageAttachment[] } | { ok: false; message: string }>;
  log?: OrcaInterAgentDispatcherLogger;
}

/** queued 消息的 accepted 副作用状态，用于派发失败时只回滚已经执行过的副作用。 */
interface QueuedOrcaInterAgentAcceptedCallback {
  accepted: () => void | Promise<void>;
  rollback?: () => void | Promise<void>;
  commit?: () => void | Promise<void>;
  didRun: boolean;
}

/** Orca lead/worker 派发协调器，集中管理直发、排队、accepted 副作用和回滚生命周期。 */
export interface OrcaInterAgentDispatcher {
  reserveNextOrcaInterAgentMessage: (params: DispatchOrcaInterAgentMessageParams & { beforeReserve?: () => Promise<void>; onReserved?: () => void | Promise<void> }) => Promise<DispatchOrcaInterAgentMessageResult>;
  dispatchOrEnqueueOrcaInterAgentMessage: (
    params: DispatchOrcaInterAgentMessageParams,
  ) => Promise<DispatchOrcaInterAgentMessageResult>;
  registerQueuedOrcaInterAgentAcceptedCallback: (
    clientId: string,
    accepted: () => void | Promise<void>,
    rollback?: () => void | Promise<void>,
    commit?: () => void | Promise<void>,
  ) => void;
  runQueuedOrcaInterAgentAcceptedCallback: (
    sessionId: string,
    item: AgentInputQueuedMessage,
  ) => Promise<void> | undefined;
  rollbackQueuedOrcaInterAgentAcceptedCallback: (
    sessionId: string,
    clientId: string | undefined,
  ) => Promise<void>;
  settleQueuedOrcaInterAgentAcceptedCallback: (
    sessionId: string,
    sendOpts: AgentInputSendOpts,
    result: AgentInputSendResult,
  ) => Promise<void>;
  discardQueuedOrcaInterAgentAcceptedCallback: (clientId: string) => void;
}

export function createOrcaInterAgentDispatcher<TSessionMeta>(
  deps: OrcaInterAgentDispatcherDeps<TSessionMeta>,
): OrcaInterAgentDispatcher {
  const log = deps.log ?? defaultLog;
  const queuedOrcaInterAgentAcceptedCallbacks = new Map<string, QueuedOrcaInterAgentAcceptedCallback>();

  const registerQueuedOrcaInterAgentAcceptedCallback = (
    clientId: string,
    accepted: () => void | Promise<void>,
    rollback?: () => void | Promise<void>,
    commit?: () => void | Promise<void>,
  ): void => {
    queuedOrcaInterAgentAcceptedCallbacks.set(clientId, {
      accepted,
      rollback,
      commit,
      didRun: false,
    });
  };

  const rollbackQueuedOrcaInterAgentAcceptedCallback = async (
    sessionId: string,
    clientId: string | undefined,
  ): Promise<void> => {
    if (!clientId) return;
    const callback = queuedOrcaInterAgentAcceptedCallbacks.get(clientId);
    if (!callback?.didRun) return;
    queuedOrcaInterAgentAcceptedCallbacks.delete(clientId);
    await runAcceptedRollback(callback.rollback, sessionId, clientId, log);
  };

  const settleQueuedOrcaInterAgentAcceptedCallback = async (
    sessionId: string,
    sendOpts: AgentInputSendOpts,
    result: AgentInputSendResult,
  ): Promise<void> => {
    const clientId = sendOpts.persistUserMessage?.clientId;
    if (!clientId) return;
    const callback = queuedOrcaInterAgentAcceptedCallbacks.get(clientId);
    if (!callback) return;
    if (result.kind === 'session-dispatch' && result.dispatched) {
      queuedOrcaInterAgentAcceptedCallbacks.delete(clientId);
      if (callback.didRun) {
        await runAcceptedCallback(callback.commit, sessionId, clientId, log);
      }
      return;
    }
    if (callback.didRun) {
      queuedOrcaInterAgentAcceptedCallbacks.delete(clientId);
      await runAcceptedRollback(callback.rollback, sessionId, clientId, log);
    }
  };

  const runQueuedOrcaInterAgentAcceptedCallback = (
    sessionId: string,
    item: AgentInputQueuedMessage,
  ): Promise<void> | undefined => {
    const callback = queuedOrcaInterAgentAcceptedCallbacks.get(item.clientId);
    if (!callback) return undefined;
    callback.didRun = true;
    return runAcceptedCallback(callback.accepted, sessionId, item.clientId, log);
  };

  const discardQueuedOrcaInterAgentAcceptedCallback = (clientId: string): void => {
    queuedOrcaInterAgentAcceptedCallbacks.delete(clientId);
  };

  const dispatchOrEnqueueOrcaInterAgentMessage = async (
    params: DispatchOrcaInterAgentMessageParams,
  ): Promise<DispatchOrcaInterAgentMessageResult> => {
    const [meta, dbRow] = await Promise.all([
      deps.getSessionMeta(params.targetSessionId).catch(() => null),
      deps.getSessionRowSnapshot(params.targetSessionId),
    ]);
    if (!meta || !dbRow) {
      return {
        ok: false,
        dispatchOutcome: {
          ...createHostSendFailure('SEND_FAILED', `session ${params.targetSessionId} not found`),
          source: params.meta.source,
          context: params.meta.context,
        },
      };
    }
    if (dbRow.status === 'archived' || dbRow.status === 'deleted') {
      return {
        ok: false,
        dispatchOutcome: {
          ...createHostSendFailure('SEND_FAILED', `session ${params.targetSessionId} is ${dbRow.status}`),
          source: params.meta.source,
          context: params.meta.context,
        },
      };
    }

    const clientId = deps.createId();
    const senderLabel = params.source === 'worker' && params.workerId
      ? await deps.resolveWorkerSenderLabel(params.workerId, params.senderLabel).catch(() => params.senderLabel)
      : params.senderLabel;
    const agentMessageText = formatAgentMessage(params.source, params.rawContent, params.workerId, senderLabel);
    const persistedContent = formatOrcaCommunicationMessage(params.source, params.rawContent);
    const senderWorkerId = params.source === 'worker' ? params.workerId : undefined;
    const autoBridgeFailureWorkerId = params.autoBridgeFailure ? senderWorkerId : undefined;
    let acceptedDidRun = false;
    let revokeDirectReceipt: (() => void) | undefined;
    const runAccepted = async (): Promise<void> => {
      acceptedDidRun = true;
      const recovery = params.source === 'lead' ? deps.directWorkerRecovery : undefined;
      const runtime = recovery && deps.getLiveSession(params.targetSessionId);
      const generation = runtime?.getTurnGeneration?.();
      const signal = recovery?.getInputAbortSignal(params.targetSessionId);
      await params.onAccepted?.();
      if (recovery && runtime && generation !== undefined && signal && !signal.aborted) {
        const createOpts = await deps.buildCreateOptsForQueuedSession(params.targetSessionId, meta);
        const item = buildQueuedOrcaInterAgentMessage({
          clientId, agentMessageText, persistedContent, rawContent: params.rawContent,
          senderLabel, createOpts, files: imageFiles,
        });
        revokeDirectReceipt = recovery.rememberDirectWorkerInput(runtime, generation, item, signal);
      }
    };
    const rollbackAcceptedForRequeue = async (): Promise<void> => {
      revokeDirectReceipt?.();
      if (!acceptedDidRun) return;
      await runAcceptedRollback(params.onAcceptedRollback, params.targetSessionId, clientId, log);
      acceptedDidRun = false;
    };
    const failureResult = async (dispatchOutcome: CollabDispatchFailureOutcome): Promise<DispatchOrcaInterAgentMessageResult> => {
      revokeDirectReceipt?.();
      if (acceptedDidRun) {
        await runAcceptedRollback(params.onAcceptedRollback, params.targetSessionId, clientId, log);
      }
      return { ok: false, dispatchOutcome };
    };
    let imageFiles: AgentInputSerializedFile[] = [];
    if (params.imagePaths?.length) {
      // AWB 会话的引擎在本机 Server 侧，图片与本机会话同口径；SSH 远端目标在入口拒绝。
      if (dbRow.remoteHostId && dbRow.remoteHostId !== 'awb') {
        return {
          ok: false,
          dispatchOutcome: {
            ...createHostSendFailure(
              'SEND_FAILED',
              'image attachments are only supported for local sessions; SSH remote targets are not supported',
            ),
            source: params.meta.source,
            context: params.meta.context,
          },
        };
      }
      if (!deps.validateImageAttachments) {
        return {
          ok: false,
          dispatchOutcome: {
            ...createHostSendFailure('SEND_FAILED', 'image attachments are not supported by this host'),
            source: params.meta.source,
            context: params.meta.context,
          },
        };
      }
      const validated = await deps.validateImageAttachments(params.imagePaths);
      if (!validated.ok) {
        return {
          ok: false,
          dispatchOutcome: {
            ...createHostSendFailure('SEND_FAILED', validated.message),
            source: params.meta.source,
            context: params.meta.context,
          },
        };
      }
      imageFiles = validated.images.map((image) => ({
        id: deps.createId(), name: image.name, path: image.path, ext: image.ext,
        size: image.size, category: 'image', mimeType: image.mimeType,
        pathOrigin: 'desktop-host' as const,
      }));
    }
    const agentMessageTextWithImages = async (): Promise<UserMessage> => {
      const text = agentMessageText;
      if (imageFiles.length === 0) return { type: 'user', content: text };
      return { type: 'user', content: [
        { type: 'text', text },
        ...imageFiles.map((file) => ({ type: 'image' as const, path: file.path, mimeType: file.mimeType, pathOrigin: 'desktop-host' as const })),
      ] };
    };

    const dispatchReceipt = {
      targetTitle: dbRow.title,
      targetLastUserSendAt: dbRow.userSendAt !== null
        ? new Date(dbRow.userSendAt).toISOString()
        : null,
    };
    // senderLabel 口径 = worker 的 role。包侧路径只有 workerId 可传, host 这里反查 role 覆盖。
    const resolveSenderLabel = async (): Promise<string> => senderLabel;
    let steerFallbackReason: OrcaSteerFallbackReason | undefined;
    // 请求了插话却落进队列时，回执必须说明原因；没请求插话时不带。
    const queuedSteerFallback = (): { steerFallbackReason?: OrcaSteerFallbackReason } =>
      params.delivery === 'steer'
        ? { steerFallbackReason: steerFallbackReason ?? 'INPUT_BOUNDARY_BUSY' }
        : {};
    const enqueueQueuedMessage = async (logEvent: string): Promise<DispatchOrcaInterAgentMessageResult> => {
      const createOpts = await deps.buildCreateOptsForQueuedSession(params.targetSessionId, meta);
      const queued = buildQueuedOrcaInterAgentMessage({
        clientId,
        agentMessageText,
        persistedContent,
        rawContent: params.rawContent,
        senderLabel: await resolveSenderLabel(),
        autoBridgeFailureWorkerId,
        senderWorkerId,
        reportDispatchId: senderWorkerId ? params.reportDispatchId : undefined,
        createOpts,
        ...(imageFiles.length ? { files: imageFiles } : {}),
      });
      if (params.onAccepted) {
        registerQueuedOrcaInterAgentAcceptedCallback(clientId, params.onAccepted, params.onAcceptedRollback, params.onAcceptedCommit);
      }
      try {
        await deps.enqueueQueuedMessage(params.targetSessionId, queued);
      } catch (error) {
        discardQueuedOrcaInterAgentAcceptedCallback(clientId);
        return failureResult({
          ...createHostSendFailure('SEND_FAILED', error instanceof Error ? error.message : String(error)),
          source: params.meta.source,
          context: params.meta.context,
        });
      }
      log.info(logEvent, {
        targetSessionId: params.targetSessionId,
        clientId,
        source: params.source,
        senderLabel: params.senderLabel,
        context: params.meta.context,
      });
      return {
        ok: true,
        mode: 'queued',
        clientId,
        dispatchOutcome: makeQueuedDispatchOutcome(params.meta.source),
        ...queuedSteerFallback(),
        ...dispatchReceipt,
      };
    };

    // 插话只由发送方显式选择（delivery=steer），且只对正在运行的目标尝试；空闲目标照常直发。
    // AWB / SSH 项目会话的引擎在 Server 上，插话同样经 same-turn steer 送达，不按 remoteHostId 拦。
    const liveTurn = deps.getLiveSession(params.targetSessionId);
    if (params.delivery === 'steer' && liveTurn?.isTurnRunning?.() === true) {
      if (!deps.steerControlInput || !liveTurn.capabilities?.sameTurnSteer.supported || !liveTurn.getTurnGeneration) {
        steerFallbackReason = 'STEER_UNSUPPORTED';
      } else if (!deps.hasSendToSessionLock(params.targetSessionId)) {
        const expectedTurn = { session: liveTurn, turnGeneration: liveTurn.getTurnGeneration() };
        try {
          // Async item preparation can cross a turn replacement.
          const createOpts = await deps.buildCreateOptsForQueuedSession(params.targetSessionId, meta);
          const item = buildQueuedOrcaInterAgentMessage({
            clientId,
            agentMessageText,
            persistedContent,
            rawContent: params.rawContent,
            senderLabel: await resolveSenderLabel(),
            createOpts,
            ...(imageFiles.length ? { files: imageFiles } : {}),
          });
          if (
            deps.getLiveSession(params.targetSessionId) === liveTurn &&
            liveTurn.isTurnRunning?.() === true &&
            liveTurn.getTurnGeneration() === expectedTurn.turnGeneration
          ) {
            const outcome = await deps.steerControlInput(params.targetSessionId, item, expectedTurn);
            if (outcome === 'steered') {
              // The message joined the running turn. Accepted callbacks claim a new turn's
              // running/auto-bridge identity, so they deliberately never run here.
              return {
                ok: true,
                mode: 'steered',
                clientId,
                dispatchOutcome: { kind: 'session-dispatch', source: params.meta.source, dispatched: true },
                ...dispatchReceipt,
              };
            }
            if (outcome === 'rejected') {
              // Input screening discarded it. Re-queueing would retry refused content.
              return failureResult({
                ...createHostSendFailure('SEND_FAILED', 'Orca message was blocked by input screening'),
                source: params.meta.source,
                context: params.meta.context,
              });
            }
            if (outcome === 'queued') {
              // The coordinator already owns this exact clientId in a paused queue. Enqueuing
              // again would duplicate it; its later drain starts a turn, so register there.
              if (params.onAccepted) {
                registerQueuedOrcaInterAgentAcceptedCallback(clientId, params.onAccepted, params.onAcceptedRollback, params.onAcceptedCommit);
              }
              return {
                ok: true,
                mode: 'queued',
                clientId,
                dispatchOutcome: makeQueuedDispatchOutcome(params.meta.source),
                steerFallbackReason: 'STEER_UNCERTAIN',
                ...dispatchReceipt,
              };
            }
            // Not delivered and nothing retained: the ordinary send/queue path is still safe.
          }
        } catch (err) {
          return failureResult({
            ...createHostSendFailure('SEND_FAILED', err instanceof Error ? err.message : String(err)),
            source: params.meta.source,
            context: params.meta.context,
          });
        }
      }
    }

    const shouldQueue = (senderWorkerId !== undefined && !deps.getLiveSession(params.targetSessionId))
      || deps.shouldQueueNewTurn(params.targetSessionId)
      || deps.hasSendToSessionLock(params.targetSessionId)
      || deps.getLiveSession(params.targetSessionId)?.isTurnRunning?.() === true;
    if (shouldQueue) {
      return enqueueQueuedMessage('orca inter-agent message queued');
    }

    try {
      try {
        await deps.hydrateActiveOrcaSession?.(params.targetSessionId, meta);
      } catch (error) {
        if (!senderWorkerId) throw error;
        log.warn('Orca Lead hydration failed before report delivery', { sessionId: params.targetSessionId });
        return enqueueQueuedMessage('orca report queued after Lead hydration failed');
      }
      const live = deps.getLiveSession(params.targetSessionId);
      if (senderWorkerId && !live) {
        return enqueueQueuedMessage('orca report queued after Lead runtime closed');
      }
      if (live?.isTurnRunning?.() || deps.hasSendToSessionLock(params.targetSessionId)) {
        return enqueueQueuedMessage('orca inter-agent message queued after runtime preparation');
      }
      if (live) {
        const result = await sendPersistedUserMessageToSession(deps, {
          session: live,
          dbContent: persistedContent,
          agentMessage: await agentMessageTextWithImages(),
          clientId,
          source: params.meta.source,
          context: params.meta.context,
          origin: {
            kind: 'orca', senderLabel, displayText: params.rawContent,
            ...(autoBridgeFailureWorkerId ? { autoBridgeFailureWorkerId } : {}),
          },
          onAccepted: runAccepted,
        });
        if (result.dispatched) {
          if (acceptedDidRun) {
            await runAcceptedCallback(params.onAcceptedCommit, params.targetSessionId, clientId, log);
          }
          return { ok: true, mode: 'dispatched', clientId, dispatchOutcome: result.dispatchOutcome, ...dispatchReceipt };
        }
        if (result.dispatchOutcome.kind === 'host-send' && result.dispatchOutcome.code === 'SESSION_RUNNING') {
          await rollbackAcceptedForRequeue();
          return enqueueQueuedMessage('orca inter-agent message queued after SESSION_RUNNING race');
        }
        if (senderWorkerId && !acceptedDidRun && deps.getLiveSession(params.targetSessionId) !== live &&
          result.dispatchOutcome.kind === 'host-send' && result.dispatchOutcome.code === 'SESSION_NOT_FOUND') {
          return enqueueQueuedMessage('orca report queued after Lead runtime changed before acceptance');
        }
        return failureResult(result.dispatchOutcome);
      }

      // 带图 no-live(换窗/重建中)与纯文本排队语义对齐:携 files 入队,
      // drain 经 sendToAgent 用 createOpts 重建 session 后送达,不静默丢图。
      if (imageFiles.length > 0) {
        return enqueueQueuedMessage('orca inter-agent message queued for no-live target with images');
      }
      const result = await deps.sendToSessionInternal({
        targetSessionId: params.targetSessionId,
        message: agentMessageText,
        persistedContent,
        clientId,
        onAccepted: runAccepted,
        onAcceptedRollback: params.onAcceptedRollback,
        onAcceptedCommit: params.onAcceptedCommit,
        resumeWithStoredPermissionMode: true,
        origin: {
          kind: 'orca',
          senderLabel: await resolveSenderLabel(),
          displayText: params.rawContent,
          ...(autoBridgeFailureWorkerId ? { autoBridgeFailureWorkerId } : {}),
        },
      });
      if (result.ok) {
        if (result.wakeKind === 'queued') {
          // accepted 后仍可能因 SESSION_RUNNING 转入队列，先撤销这次临时副作用。
          await rollbackAcceptedForRequeue();
        }
        if (result.wakeKind !== 'queued' && acceptedDidRun) {
          await runAcceptedCallback(params.onAcceptedCommit, params.targetSessionId, clientId, log);
        }
        return {
          ok: true,
          mode: result.wakeKind === 'queued' ? 'queued' : 'dispatched',
          clientId,
          dispatchOutcome: result.wakeKind === 'queued'
            ? makeQueuedDispatchOutcome(params.meta.source)
            : {
                kind: 'session-dispatch',
                source: params.meta.source,
                dispatched: true,
              },
          ...(result.wakeKind === 'queued' ? queuedSteerFallback() : {}),
          targetTitle: result.targetTitle,
          targetLastUserSendAt: result.targetLastUserSendAt,
        };
      }
      return failureResult({
        ...createHostSendFailure(result.errorCode === 'BUSY' ? 'SESSION_RUNNING' : 'SEND_FAILED', result.message),
        source: params.meta.source,
        context: params.meta.context,
      });
    } catch (err) {
      return failureResult({
        ...createHostSendFailure(deps.isSessionRunningError(err) ? 'SESSION_RUNNING' : 'SEND_FAILED', err instanceof Error ? err.message : String(err)),
        source: params.meta.source,
        context: params.meta.context,
      });
    }
  };

  const reserveNextOrcaInterAgentMessage: OrcaInterAgentDispatcher['reserveNextOrcaInterAgentMessage'] = async params => {
    await params.beforeReserve?.();
    const meta = await deps.getSessionMeta(params.targetSessionId);
    await params.beforeReserve?.();
    const row = await deps.getSessionRowSnapshot(params.targetSessionId);
    await params.beforeReserve?.();
    if (!meta || !row || row.status === 'archived' || row.status === 'deleted' || !deps.reserveNextInput) {
      return { ok: false, dispatchOutcome: { ...createHostSendFailure('SEND_FAILED', 'target unavailable for reserved input'), source: params.meta.source, context: params.meta.context } };
    }
    const restored = await deps.ensureQueueRestored?.(params.targetSessionId);
    await params.beforeReserve?.();
    if (restored === false) {
      return { ok: false, dispatchOutcome: { ...createHostSendFailure('SEND_FAILED', 'input queue restoration failed'), source: params.meta.source, context: params.meta.context } };
    }
    const createOpts = await deps.buildCreateOptsForQueuedSession(params.targetSessionId, meta);
    await params.beforeReserve?.();
    const senderLabel = params.source === 'worker' && params.workerId
      ? await deps.resolveWorkerSenderLabel(params.workerId, params.senderLabel) : params.senderLabel;
    await params.beforeReserve?.();
    const clientId = deps.createId();
    const item = buildQueuedOrcaInterAgentMessage({ clientId, agentMessageText: formatAgentMessage(params.source, params.rawContent, params.workerId), persistedContent: formatOrcaCommunicationMessage(params.source, params.rawContent), rawContent: params.rawContent, senderLabel, createOpts });
    if (params.onAccepted) registerQueuedOrcaInterAgentAcceptedCallback(clientId, params.onAccepted, params.onAcceptedRollback, params.onAcceptedCommit);
    try { deps.reserveNextInput(params.targetSessionId, item); }
    catch (error) { discardQueuedOrcaInterAgentAcceptedCallback(clientId); throw error; }
    await params.onReserved?.();
    return { ok: true, mode: 'queued', clientId, dispatchOutcome: makeQueuedDispatchOutcome(params.meta.source), targetTitle: row.title, targetLastUserSendAt: row.userSendAt === null ? null : new Date(row.userSendAt).toISOString() };
  };

  return {
    reserveNextOrcaInterAgentMessage,
    dispatchOrEnqueueOrcaInterAgentMessage,
    registerQueuedOrcaInterAgentAcceptedCallback,
    runQueuedOrcaInterAgentAcceptedCallback,
    rollbackQueuedOrcaInterAgentAcceptedCallback,
    settleQueuedOrcaInterAgentAcceptedCallback,
    discardQueuedOrcaInterAgentAcceptedCallback,
  };
}

async function sendPersistedUserMessageToSession<TSessionMeta>(
  deps: OrcaInterAgentDispatcherDeps<TSessionMeta>,
  params: {
    session: PersistedUserMessageSession;
    dbContent: string;
    agentMessage: UserMessage;
    clientId?: string;
    source: string;
    context: string;
    origin?: AgentInputQueuedMessage['origin'];
    onAccepted?: () => void | Promise<void>;
  },
): Promise<CollabDirectDispatchResult> {
  const { session, dbContent, agentMessage, clientId = deps.createId(), source, context, origin, onAccepted } = params;
  let turnChangeSetStarted = false;
  const result = await resolveCollabDispatchResult(
    () => session.send(agentMessage, {
      planMode: false,
      throwOnStartFailure: true,
      onAccepted: async () => {
        // maker-core 会在 vendor handle.send 前 await 此 hook；必须先落库，再运行 accepted 副作用。
        await deps.createDbMessage(session.id, {
          clientId,
          role: 'user',
          content: dbContent,
          ...(origin ? { agentMeta: { origin } } : {}),
        });
        await deps.beginDirectTurnChangeSet(session.id, clientId);
        turnChangeSetStarted = true;
        await runAcceptedCallback(onAccepted, session.id, clientId, deps.log ?? defaultLog);
      },
    }),
    { source, context },
  );
  if (turnChangeSetStarted && !result.dispatched) {
    deps.abortDirectTurnChangeSet(session.id);
  }
  return result;
}

function makeQueuedDispatchOutcome(source: string): CollabDispatchQueuedOutcome {
  return {
    kind: 'session-dispatch',
    source,
    dispatched: true,
    wakeKind: 'queued',
  };
}

/**
 * 按 lead→worker 排队消息的原始派发格式重建正文,供「修改排队消息」能力使用。
 * text / persistedContent / chatMessage.content / origin.displayText 四处的格式
 * 耦合与 buildQueuedOrcaInterAgentMessage 同源(formatAgentMessage /
 * formatOrcaCommunicationMessage);身份与调度字段(clientId / createOpts /
 * chatMessage.createdAt / origin.senderLabel)全部锚定原条目不变。
 */
export function rebuildQueuedOrcaLeadMessage(
  entry: AgentInputQueuedMessage,
  rawContent: string,
  workerId?: string,
): AgentInputQueuedMessage {
  const agentMessageText = formatAgentMessage('lead', rawContent, workerId);
  const persistedContent = formatOrcaCommunicationMessage('lead', rawContent);
  return {
    ...entry,
    text: agentMessageText,
    persistedContent,
    chatMessage: {
      ...entry.chatMessage,
      content: persistedContent,
    },
    ...(entry.origin?.kind === 'orca'
      ? { origin: { ...entry.origin, displayText: rawContent } }
      : {}),
  };
}

export function rebuildQueuedOrcaWorkerMessage(
  entry: AgentInputQueuedMessage, raw: string, workerId: string, workerRole: string,
): AgentInputQueuedMessage {
  const persistedContent = formatOrcaCommunicationMessage('worker', raw);
  return {
    ...entry,
    text: formatAgentMessage('worker', raw, workerId, workerRole),
    persistedContent,
    chatMessage: { ...entry.chatMessage, content: persistedContent },
    ...(entry.origin?.kind === 'orca' ? { origin: { ...entry.origin, displayText: raw } } : {}),
  };
}

function buildQueuedOrcaInterAgentMessage(params: {
  clientId: string;
  agentMessageText: string;
  persistedContent: string;
  rawContent: string;
  senderLabel: string;
  autoBridgeFailureWorkerId?: string;
  senderWorkerId?: string;
  reportDispatchId?: string;
  createOpts: AgentInputCreateOpts;
  files?: AgentInputSerializedFile[];
}): AgentInputQueuedMessage {
  const createdAt = new Date().toISOString();
  return {
    clientId: params.clientId,
    text: params.agentMessageText,
    persistedContent: params.persistedContent,
    model: params.createOpts.model,
    effort: params.createOpts.effort ?? '',
    permissionMode: params.createOpts.permissionMode ?? 'bypassPermissions',
    workingDir: params.createOpts.workingDir,
    vendorOptions: params.createOpts.vendorOptions,
    chatMessage: {
      clientId: params.clientId,
      role: 'user',
      content: params.persistedContent,
      createdAt,
    },
    createOpts: params.createOpts,
    ...(params.files?.length ? { files: params.files } : {}),
    origin: {
      kind: 'orca',
      senderLabel: params.senderLabel,
      displayText: params.rawContent,
      ...(params.autoBridgeFailureWorkerId ? { autoBridgeFailureWorkerId: params.autoBridgeFailureWorkerId } : {}),
      ...(params.senderWorkerId ? { senderWorkerId: params.senderWorkerId } : {}),
      ...(params.reportDispatchId ? { reportDispatchId: params.reportDispatchId } : {}),
    },
  };
}
