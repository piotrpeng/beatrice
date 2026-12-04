// Modified by the Kwork project.
import { randomUUID } from 'node:crypto';
import type { AgentKind } from '@cindy/maker-core';
import type { OrcaTaskActionGuard } from './orcaTaskActionAuthority.js';
import { AcceptedCallbackDispatchCancelled } from './acceptedCallbackRunner.js';

import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { createHostSendFailure } from '../maker-host/send-outcome.js';
import type {
  CollabDispatchFailureOutcome,
  CollabDispatchQueuedOutcome,
  CollabDispatchSuccessOutcome,
} from './collabSendOutcome.js';
import { rebuildQueuedOrcaLeadMessage, rebuildQueuedOrcaWorkerMessage } from './orcaInterAgentDispatcher.js';
import { isOrcaCollaborationInput } from './agent-input-coordinator.js';
import type {
  OrcaCapturedWorkerReport, OrcaWorkerReportOperation, OrcaWorkerReportQueueIdentity, OrcaWorkerReportQueueResult,
} from '@cindy/orca-workflow';
import {
  createSessionQueueControlService,
  type QueuedSteerFallbackReason,
  type QueuedSteerOutcome,
} from './sessionQueueControl.js';
import type { OrcaSteerFallbackReason } from './orcaInterAgentDispatcher.js';

/**
 * OrcaTeamService 只接管已存在 worker 的派活、释放、归档与 auto-bridge。
 * 普通 worker 创建由 OrcaWorkerCreationService 处理；开启协同的 team 生命周期编排由 OrcaLifecycleService 处理。
 * 契约锚点：accepted/rollback 与 terminal auto-bridge 不变量见 docs/dev-rules/orca-team-architecture.md「协同运行时行为契约」。
 */
export type OrcaWorkerStatus = 'idle' | 'running' | 'done' | 'error';
export type OrcaWorkerEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

/** 从 store 读出的 worker 快照；service 不持有 Drizzle row，方便测试和 provider 复用。 */
export interface OrcaWorkerRecordSnapshot {
  id: string;
  teamId: string;
  leadSessionId: string;
  sessionId: string;
  status: OrcaWorkerStatus;
  label: string | null;
  role: string;
  focused: boolean;
  idleSince: string | null;
  session: {
    title: string;
    agentKind: AgentKind;
    model: string;
    effort: string | null;
    permissionMode: string;
    fastMode: boolean;
  };
}

/** worker 与 lead 的最小链接信息，足够完成 resume、broadcast 和 auto-bridge。 */
export interface OrcaWorkerLinkSnapshot {
  workerId: string;
  teamId: string;
  workerSessionId: string;
  leadSessionId: string;
}

/** send_to_worker 对外允许暴露的错误码，内部 host-send code 必须在 service 边界归一。 */
export type SendToWorkerFailureCode =
  | 'NOT_FOUND'
  | 'ARCHIVED'
  | 'DELETED'
  | 'BUSY'
  | 'AGENT_NOT_READY'
  | 'INVALID_ARGS'
  | 'INTERNAL';

/** provider / IPC 共享的 send_to_worker 结果；worker 派活不允许创建新 session。 */
export type SendToWorkerResult =
  | {
      ok: true;
      agentKind: AgentKind;
      wakeKind: 'resumed' | 'already-active' | 'queued' | 'steered';
      targetTitle: string | null;
      targetLastUserSendAt: string | null;
      /** wakeKind='queued' 时回传:排队消息的可寻址句柄,供 lead 后续查看/修改/撤回。 */
      queuedMessageId?: string;
      /** 请求插话却进了队列时的原因。 */
      steerFallbackReason?: OrcaSteerFallbackReason;
      supersededFailureNotices?: WithdrawnWorkerFailureNotice[];
    }
  | {
      ok: false;
      errorCode: SendToWorkerFailureCode;
      message: string;
    };

/** 底层派发只暴露 dispatch/queue 结果；service 根据派发前 live 状态映射 wakeKind。 */
export type DispatchWorkerMessageResult =
  | {
      ok: true;
      mode: 'dispatched' | 'queued' | 'steered';
      /** 底层 dispatcher 为该消息生成的 clientId;queued 模式下即队列内寻址句柄。 */
      clientId: string;
      dispatchOutcome: CollabDispatchSuccessOutcome | CollabDispatchQueuedOutcome;
      targetTitle: string | null;
      targetLastUserSendAt: string | null;
      steerFallbackReason?: OrcaSteerFallbackReason;
    }
  | {
      ok: false;
      dispatchOutcome: CollabDispatchFailureOutcome;
    };

/** service 内部 worker 派活请求，dispatchMeta 用于保留 MCP/IPC 调用来源和诊断上下文。 */
export interface DispatchWorkerTaskParams {
  targetSessionId: string;
  message: string;
  /** 发送方显式选择插话时传入;缺省普通直发/排队。 */
  delivery?: 'queue' | 'steer';
  imagePaths?: string[];
  dispatchMeta: {
    source: string;
    context: string;
  };
}

/** worker 派活的 domain 结果，保留 queued 与 dispatchOutcome 供不同 adapter 自行翻译。 */
export type DispatchWorkerTaskResult =
  | {
      dispatched: true;
      queued?: false;
      dispatchOutcome: CollabDispatchSuccessOutcome;
      agentKind: AgentKind;
      wakeKind: 'resumed' | 'already-active' | 'steered';
      targetTitle: string | null;
      targetLastUserSendAt: string | null;
    }
  | {
      dispatched: false;
      queued: true;
      dispatchOutcome: CollabDispatchQueuedOutcome;
      agentKind: AgentKind;
      wakeKind: 'queued';
      targetTitle: string | null;
      targetLastUserSendAt: string | null;
      /** 排队消息的可寻址句柄(coordinator 队列内的 clientId)。 */
      queuedMessageId: string;
      steerFallbackReason?: OrcaSteerFallbackReason;
    }
  | {
      dispatched: false;
      queued?: false;
      dispatchOutcome: CollabDispatchFailureOutcome;
    };

/** 简单生命周期操作的 domain result，供 IPC 与 MCP adapter 各自翻译。 */
export interface WithdrawnWorkerFailureNotice {
  queuedMessageId: string;
  text: string;
}

export type OrcaOkResult = { ok: true; workerId?: string; withdrawnFailureNotices?: number } | { ok: false; errorCode: string; message: string };

/** worker 排队消息控制(list/update/cancel)对外暴露的失败码。 */
export type WorkerQueuedMessageFailureCode =
  | 'WORKER_NOT_FOUND'
  | 'QUEUED_MESSAGE_NOT_FOUND'
  | 'NOT_LEAD_MESSAGE'
  | 'NOT_ORCA_MESSAGE'
  | 'MESSAGE_CONSUMING'
  | 'INVALID_ARGS'
  | 'QUEUE_CHANGED'
  | 'INTERNAL';

type AssertControlCurrent = OrcaTaskActionGuard;
export type UpdateWorkerResult =
  | { ok: true; workerId: string; role: string; label: string | null }
  | { ok: false; errorCode: string; message: string };
export type InterruptWorkerResult =
  | { ok: true; workerId: string; agentKind: AgentKind; queuedMessageId: string; stopOutcome: 'requested' | 'waiting-for-safe-point' | 'no-active-turn' | 'unsupported' | 'unconfirmed'; queuePaused: boolean; supersededFailureNotices?: WithdrawnWorkerFailureNotice[] }
  | { ok: false; errorCode: string; message: string };
export type MergeWorkerQueuedMessagesResult =
  | { ok: true; workerId: string | null; queuedMessageId: string; messages: WorkerQueuedMessageSnapshot[] }
  | { ok: false; errorCode: string; message: string; messages?: WorkerQueuedMessageSnapshot[] };

/**
 * worker 队列里单条排队消息的 lead 可见投影。口径是「看得全、只能动自己的」
 * (2026-07-21 产品决策):三种来源的条目都回传正文(lead 条目取
 * origin.displayText 原始正文,用户手打 / scheduler 条目取排队正文),让 lead
 * 能基于完整队列内容做编排决策;但修改 / 撤回仍只对 lead 自己的 orca 条目开放。
 */
export interface WorkerQueuedMessageSnapshot {
  queuedMessageId: string;
  position: number;
  /** worker = Lead 自己队列里的 Worker 回报;lead = worker 队列里 Lead 发的消息。 */
  source: 'lead' | 'worker' | 'user' | 'scheduler';
  content: string;
  /** true = 该条正在 steering 投递中,不可修改 / 撤回。 */
  consuming: boolean;
}

/** 排队消息控制的 domain result。 */
export type WorkerQueuedMessageControlResult =
  | { ok: true; workerId: string; queuedMessageId: string }
  | { ok: false; errorCode: WorkerQueuedMessageFailureCode; message: string };

type WorkerQueuedMessageFailure = { ok: false; errorCode: WorkerQueuedMessageFailureCode; message: string };

/** workerId=null 表示操作的是 Lead 自己的输入队列。 */
export type SteerWorkerQueuedMessageResult =
  | {
      ok: true;
      workerId: string | null;
      queuedMessageId: string;
      delivery: 'steered' | 'queued';
      reason?: QueuedSteerFallbackReason;
    }
  | WorkerQueuedMessageFailure;

export type MoveWorkerQueuedMessageResult =
  | { ok: true; workerId: string | null; queuedMessageId: string; position: number }
  | WorkerQueuedMessageFailure;

export type ListWorkerQueuedMessagesResult =
  /** workerId=null = Lead 自己的输入队列。 */
  | { ok: true; workerId: string | null; workerSessionId: string; status: OrcaWorkerStatus | null; isWorking: boolean; willQueue: boolean; queuePaused: boolean;
      messages: WorkerQueuedMessageSnapshot[] }
  | { ok: false; errorCode: 'WORKER_NOT_FOUND' | 'INTERNAL'; message: string };

/** worker turn 终止后由 register.ts 的事件 adapter 回调 service。 */
export interface WorkerTerminalTurnParams {
  sessionId: string;
  status: 'done' | 'error';
  finalText: string;
  capture?: WorkerTerminalTurnCapture;
}

export interface WorkerTerminalTurnCapture {
  sessionId: string;
  manualInterrupt: OrcaManualInterruptSnapshot | null;
  autoBridgeIdentity: object | null;
  runtime?: { getTurnGeneration?(): number } | null;
  turnGeneration?: number;
}

/** INPUT_STOP / ABORT_SESSION 记录的手动中断快照，用来让 terminal handler 静默收尾。 */
export interface OrcaManualInterruptSnapshot {
  reason: string;
}

export interface OrcaDeliveryPermissionBaseline {
  mode: string;
  planEnabled: boolean;
  permissionGeneration?: number;
  planGeneration?: number;
}

export interface OrcaDeliverySessionRowSnapshot {
  status: string;
  clearedAt: number | null;
  permissionMode: string;
  planModeEnabled: boolean;
}

export interface OrcaDeliveryLiveSnapshot {
  stablePermissionModeState: { mode: string | null; generation?: number } | null;
  stablePlanModeState: { enabled: boolean; generation?: number } | null;
}

export type OrcaDeliveryVerdict = 'ok' | 'task-gone' | 'permissions-changing' | 'permissions-changed';

/**
 * Capture independent persisted/runtime baselines for delivery callbacks. A rehydrated runtime
 * may carry permission semantics that are not reflected in the persisted session row, so the two
 * sources must never be mixed when deciding whether a delayed dispatch is still deliverable.
 */
export function captureOrcaDeliveryBaselines(input: {
  row: OrcaDeliverySessionRowSnapshot | null;
  live: OrcaDeliveryLiveSnapshot | null;
}): {
  clearedAtAtCapture: number | null;
  persistedAtCapture: OrcaDeliveryPermissionBaseline | null;
  liveAtCapture: OrcaDeliveryPermissionBaseline | null;
} {
  const livePermission = input.live?.stablePermissionModeState;
  const livePlan = input.live?.stablePlanModeState;
  return {
    clearedAtAtCapture: input.row?.clearedAt ?? null,
    persistedAtCapture: input.row
      ? { mode: input.row.permissionMode, planEnabled: input.row.planModeEnabled }
      : null,
    liveAtCapture: livePermission?.mode && livePlan
      ? {
          mode: livePermission.mode,
          planEnabled: livePlan.enabled,
          ...(livePermission.generation !== undefined ? { permissionGeneration: livePermission.generation } : {}),
          ...(livePlan.generation !== undefined ? { planGeneration: livePlan.generation } : {}),
        }
      : null,
  };
}

/** Pure delivery-scope decision used by the register adapter and unit tests. */
export function evaluateOrcaDeliveryScope(input: {
  clearedAtAtCapture: number | null;
  persistedAtCapture: OrcaDeliveryPermissionBaseline | null;
  liveAtCapture: OrcaDeliveryPermissionBaseline | null;
  row: OrcaDeliverySessionRowSnapshot | null;
  live: OrcaDeliveryLiveSnapshot | null;
}): OrcaDeliveryVerdict {
  const { row, live } = input;
  if (!row || row.status === 'deleted' || row.clearedAt !== input.clearedAtAtCapture) return 'task-gone';
  if (live) {
    const permission = live.stablePermissionModeState;
    const plan = live.stablePlanModeState;
    if (!permission?.mode || !plan) return 'permissions-changing';
    if (!input.liveAtCapture
      || permission.mode !== input.liveAtCapture.mode
      || plan.enabled !== input.liveAtCapture.planEnabled
      || permission.generation !== input.liveAtCapture.permissionGeneration
      || plan.generation !== input.liveAtCapture.planGeneration) return 'permissions-changed';
    return 'ok';
  }
  if (!input.persistedAtCapture
    || row.permissionMode !== input.persistedAtCapture.mode
    || row.planModeEnabled !== input.persistedAtCapture.planEnabled) return 'permissions-changed';
  return 'ok';
}

/** service 的 I/O 边界。register.ts 只负责把 DB、Maker、IPC broadcast 作为依赖组合进来。 */
export interface OrcaTeamServiceDeps {
  captureControlAuthority?: (leadSessionId: string) => Promise<AssertControlCurrent>;
  reserveWorkerMessage?: (params: Parameters<OrcaTeamServiceDeps['dispatchWorkerMessage']>[0] & { beforeReserve?: AssertControlCurrent; onReserved?: () => void | Promise<void> }) => Promise<DispatchWorkerMessageResult>;
  requestWorkerInterrupt?: (sessionId: string) => Promise<{ stopOutcome: 'requested' | 'waiting-for-safe-point' | 'no-active-turn' | 'unsupported' | 'unconfirmed'; queuePaused: boolean }>;
  getWorkerQueuePaused?: (sessionId: string) => boolean;
  ensureWorkerQueueRestored?: (sessionId: string) => Promise<boolean>;
  mergeQueuedMessages?: (sessionId: string, clientIds: string[], next: AgentInputQueuedMessage, expectedEntries?: readonly AgentInputQueuedMessage[]) => boolean;
  updateWorkerIdentity?: (patch: { workerId: string; role?: string; label?: string | null }) => Promise<UpdateWorkerResult>;
  /** 延迟 accepted / terminal 回调的交付级授权；不复用发起 turn 的旧 guard。 */
  captureDeliveryAuthority?: (leadSessionId: string) => Promise<() => Promise<void>>;
  getWorkerLinkBySessionId(workerSessionId: string): Promise<OrcaWorkerLinkSnapshot | null>;
  getWorkerLinkByWorkerId(workerId: string): Promise<OrcaWorkerLinkSnapshot | null>;
  listWorkersByLead(leadSessionId: string): Promise<OrcaWorkerRecordSnapshot[]>;
  getLiveSession(sessionId: string): { isTurnRunning(): boolean; getTurnGeneration?(): number } | null;
  resumeWorkerSession(worker: OrcaWorkerRecordSnapshot, link: OrcaWorkerLinkSnapshot, assertCurrent?: AssertControlCurrent): Promise<void>;
  cancelWorkerResume?(sessionId: string): void;
  updateWorkerStatus(workerId: string, status: OrcaWorkerStatus): Promise<void>;
  markWorkerIdle(workerId: string, assertCurrent?: AssertControlCurrent): Promise<void>;
  markWorkerIdleIfStatus(workerId: string, expectedStatus: 'done', assertCurrent?: AssertControlCurrent): Promise<boolean>;
  restoreWorkerDoneIfIdle(workerId: string): Promise<boolean>;
  closeWorkerSession(sessionId: string, assertCurrent?: AssertControlCurrent): Promise<void>;
  /** 与 Session.send reservation 原子互斥；false 表示 direct send/turn 已先取得会话。 */
  closeWorkerSessionIfIdle(sessionId: string): Promise<boolean>;
  /** pending / dispatch-boundary / recovery 输入任一存在时返回 true。 */
  hasPendingWorkerInput(sessionId: string): Promise<boolean>;
  /** send_to_session 的恢复/直发锁覆盖 bootstrap 到 Session.send reservation 的窗口。 */
  hasSendToSessionLock(sessionId: string): boolean;
  archiveWorkerSession(sessionId: string, assertCurrent?: AssertControlCurrent): Promise<void>;
  getManualInterrupt(sessionId: string): OrcaManualInterruptSnapshot | null;
  clearManualInterrupt(sessionId: string): void;
  restoreManualInterrupt(sessionId: string, snapshot: OrcaManualInterruptSnapshot): void;
  /** 归档后清理手动中断跟踪，避免 stale mark 影响后续同 id 恢复。 */
  forgetWorkerSession?(sessionId: string): void;
  broadcastOrcaWorkerChanged(leadSessionId: string): void;
  /** The Lead's last outstanding worker report was delivered or discarded. */
  onLeadWorkerReportsSettled?(leadSessionId: string): void;
  dispatchWorkerMessage(params: {
    targetSessionId: string;
    message: string;
    workerId: string;
    delivery?: 'queue' | 'steer';
    imagePaths?: string[];
    dispatchMeta: {
      source: string;
      context: string;
    };
    onAccepted?: () => void | Promise<void>;
    onAcceptedRollback?: () => void | Promise<void>;
    onAcceptedCommit?: () => void | Promise<void>;
  }): Promise<DispatchWorkerMessageResult>;
  sendAutoBridgeToLead(leadSessionId: string, message: string, workerId: string, isFailure?: true): Promise<{ accepted: boolean }>;
  /**
   * 读取目标 session 输入队列的当前快照(pendingQueue + steering 中的 clientId)。
   * 实现方(register.ts)须先 ensureQueueRestored 再读,保证崩溃恢复条目可见。
   */
  getSessionQueueSnapshot(sessionId: string): Promise<{
    pendingQueue: AgentInputQueuedMessage[];
    steeringClientIds: string[];
    consumingClientIds: string[];
    isWorking?: boolean;
    willQueue?: boolean;
    queuePaused?: boolean;
    inspectionMessages?: WorkerQueuedMessageSnapshot[];
  }>;
  /** 从队列移除一条排队消息;实现方必须走 coordinator.remove(带 discard settle)。返回是否真的移除。 */
  removeQueuedMessage(sessionId: string, clientId: string, expected?: AgentInputQueuedMessage): boolean;
  /** 整条替换一条排队消息(同 clientId 原位替换);steering / 已派发返回 false。 */
  replaceQueuedMessage(sessionId: string, clientId: string, next: AgentInputQueuedMessage, expected?: AgentInputQueuedMessage): boolean;
  steerStoredQueuedMessage(sessionId: string, clientId: string): Promise<QueuedSteerOutcome>;
  moveQueuedMessage(sessionId: string, clientId: string, position: number): number | null | 'locked';
  log: {
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
  };
}

/** Orca worker 生命周期服务。错误以结构化 result 返回，IPC adapter 再转 throwIpcError。 */
export interface OrcaTeamService {
  manageWorkerReportQueue(identity: OrcaWorkerReportQueueIdentity, operation: OrcaWorkerReportOperation): Promise<OrcaWorkerReportQueueResult>;
  interruptWorker(params: { callerLeadSessionId: string; targetSessionId: string; message: string }, assertCurrent?: AssertControlCurrent): Promise<InterruptWorkerResult>;
  updateWorker(params: { callerLeadSessionId: string; workerId: string; role?: string; label?: string | null }, assertCurrent?: AssertControlCurrent): Promise<UpdateWorkerResult>;
  mergeWorkerQueuedMessages(params: { callerLeadSessionId: string; workerRef?: string; queuedMessageIds: string[]; message: string }, assertCurrent?: AssertControlCurrent): Promise<MergeWorkerQueuedMessagesResult>;
  getWorkerQueueStatus(params: { callerLeadSessionId: string; workerRef?: string }, assertCurrent?: AssertControlCurrent): Promise<ListWorkerQueuedMessagesResult>;
  /** 可信内部路径：只供 lifecycle / host 对已解析 worker 派活，不做外部 caller 校验。 */
  dispatchWorkerTask(params: DispatchWorkerTaskParams, assertCurrent?: AssertControlCurrent): Promise<DispatchWorkerTaskResult>;
  /** 外部调用边界：按 caller lead 校验 worker 可见性。内部可信派活请用 dispatchWorkerTask。 */
  sendToWorker(params: {
    callerLeadSessionId: string;
    targetSessionId: string;
    message: string;
    delivery?: 'queue' | 'steer';
    images?: string[];
  }, assertCurrent?: AssertControlCurrent): Promise<SendToWorkerResult>;
  /** 外部调用边界：按 caller lead 校验 worker 可见性。 */
  idleWorker(params: { callerLeadSessionId: string; workerId: string; expectedStatus?: 'done' }, assertCurrent?: AssertControlCurrent): Promise<OrcaOkResult>;
  /** 外部调用边界：按 caller lead 校验 worker 可见性。 */
  archiveWorker(params: { callerLeadSessionId: string; workerId: string }, assertCurrent?: AssertControlCurrent): Promise<OrcaOkResult>;
  /**
   * 外部调用边界：列出目标 worker 输入队列中的排队消息(lead 自己的条目含正文)。
   * workerRef 省略时读取调用方自己的输入队列(调用方忙时收到的协同消息排在这里)。
   */
  listWorkerQueuedMessages(params: {
    callerLeadSessionId: string;
    workerRef?: string;
  }, assertCurrent?: AssertControlCurrent): Promise<ListWorkerQueuedMessagesResult>;
  /** 把一条 Orca 排队消息插进目标当前 turn;workerRef 省略时作用于调用方自己的队列。 */
  steerWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef?: string;
    queuedMessageId: string;
  }, assertCurrent?: AssertControlCurrent): Promise<SteerWorkerQueuedMessageResult>;
  moveWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef?: string;
    queuedMessageId: string;
    position: number;
  }, assertCurrent?: AssertControlCurrent): Promise<MoveWorkerQueuedMessageResult>;
  /** 外部调用边界：修改一条尚未派发的 lead 排队消息(整条正文替换,按原派发格式重建)。 */
  updateWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef: string;
    queuedMessageId: string;
    message: string;
  }, assertCurrent?: AssertControlCurrent): Promise<WorkerQueuedMessageControlResult>;
  /** 外部调用边界：撤回一条尚未派发的 lead 排队消息(经 coordinator remove 结清 accepted 暂存)。 */
  cancelWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef: string;
    queuedMessageId: string;
  }, assertCurrent?: AssertControlCurrent): Promise<WorkerQueuedMessageControlResult>;
  captureWorkerText(sessionId: string, text: string, opts?: { isFinal?: boolean }): void;
  captureWorkerTerminalTurn(sessionId: string): WorkerTerminalTurnCapture;
  /** Synchronous boundary: seal report ownership before a queued direct turn starts. */
  noteWorkerProductTerminal(capture: WorkerTerminalTurnCapture | undefined): void;
  clearAutoBridgeState(sessionId: string): void;
  captureLocalWorkerReport(sessionId: string): OrcaCapturedWorkerReport;
  /** True while an accepted worker task still owes this Lead its report. */
  hasPendingWorkerReports(leadSessionId: string): boolean;
  handleWorkerTurnStarted(sessionId: string): Promise<void>;
  handleWorkerTerminalTurn(params: WorkerTerminalTurnParams): Promise<void>;
}

/** ready/inFlight 与对象身份 共同保证极速 terminal 与重派活不会重复 bridge 或删错状态。 */
interface AutoBridgeState {
  pending: boolean;
  reportsInFlight: Set<Promise<void>>;
  reportDispatchId?: string;
  terminalObserved: boolean;
  ready: boolean;
  inFlight: boolean;
  workerId: string;
  leadSessionId: string;
  capturedText: string;
  retryAfterRejectedDelivery: boolean;
  productTerminal?: Pick<WorkerTerminalTurnCapture, 'runtime' | 'turnGeneration'>;
  deferred?: {
    status: 'done' | 'error';
    finalText: string;
  };
}

const MAX_CAPTURED_TEXT = 8192;

/**
 * switch_focus 专用的 worker 解析：worker_id / session_id 优先精确匹配，label 兜底。
 * 与 resolveWorkerRef（send/idle/archive 等 mutation 工具，只认 worker_id / session_id）
 * 故意不同——focus 是纯 UI 操作，额外接受人类友好的 label。命中返回该 worker，否则 null。
 */
export function findFocusTargetWorker<
  T extends { id: string; sessionId: string; label: string | null },
>(workers: readonly T[], ref: string): T | null {
  const canonicalLabel = ref.toLowerCase();
  return (
    workers.find((w) => w.id === ref || w.sessionId === ref) ??
    workers.find((w) => w.label?.toLowerCase() === canonicalLabel) ??
    null
  );
}

export function createOrcaTeamService(deps: OrcaTeamServiceDeps): OrcaTeamService {
  const autoBridge = new Map<string, AutoBridgeState>();
  type ProvisionalDispatchSettlement =
    | { outcome: 'committed' }
    | { outcome: 'rolled-back'; manualInterrupt: OrcaManualInterruptSnapshot | null };
  interface ProvisionalDispatchState {
    currentPending: AutoBridgeState;
    previousPendingIdentity: AutoBridgeState | null;
    previousManualInterrupt: OrcaManualInterruptSnapshot | null;
    settlement: Promise<ProvisionalDispatchSettlement>;
    resolveSettlement(settlement: ProvisionalDispatchSettlement): void;
  }
  const provisionalDispatches = new Map<string, ProvisionalDispatchState>();
  const queueControl = createSessionQueueControlService({
    getSnapshot: async (sessionId) => {
      const snapshot = await deps.getSessionQueueSnapshot(sessionId);
      return {
        pendingQueue: snapshot.pendingQueue,
        consumingClientIds: snapshot.consumingClientIds,
      };
    },
    replaceQueuedMessage: deps.replaceQueuedMessage,
    removeQueuedMessage: deps.removeQueuedMessage,
    steerQueuedMessage: deps.steerStoredQueuedMessage,
    moveQueuedMessage: deps.moveQueuedMessage,
  });
  /** Per-worker transition tails serialize dispatch reservations against implicit done acknowledgement. */
  const workerTransitionTails = new Map<string, Promise<void>>();
  /** Active dispatch count stays positive from pre-resume reservation through host dispatch settlement. */
  const activeWorkerDispatches = new Map<string, number>();
  const deferredDoneAcknowledgements = new Map<string, { assertDeliveryCurrent?: () => Promise<void> }>();

  async function withWorkerTransition<T>(workerId: string, operation: () => Promise<T>): Promise<T> {
    const previous = workerTransitionTails.get(workerId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    workerTransitionTails.set(workerId, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (workerTransitionTails.get(workerId) === current) {
        workerTransitionTails.delete(workerId);
      }
    }
  }

  async function reserveWorkerDispatch(workerId: string): Promise<void> {
    await withWorkerTransition(workerId, async () => {
      activeWorkerDispatches.set(workerId, (activeWorkerDispatches.get(workerId) ?? 0) + 1);
    });
  }

  async function releaseWorkerDispatch(workerId: string): Promise<void> {
    await withWorkerTransition(workerId, async () => {
      const remaining = (activeWorkerDispatches.get(workerId) ?? 1) - 1;
      if (remaining > 0) activeWorkerDispatches.set(workerId, remaining);
      else activeWorkerDispatches.delete(workerId);
    });
  }

  function setPending(sessionId: string, input: { workerId: string; leadSessionId: string }): AutoBridgeState {
    const state: AutoBridgeState = {
      pending: true,
      reportsInFlight: new Set(),
      terminalObserved: false,
      ready: false,
      inFlight: false,
      workerId: input.workerId,
      leadSessionId: input.leadSessionId,
      capturedText: '',
      retryAfterRejectedDelivery: false,
    };
    autoBridge.set(sessionId, state);
    return state;
  }

  function hasPendingWorkerReports(leadSessionId: string): boolean {
    for (const state of autoBridge.values()) {
      if (state.pending && state.leadSessionId === leadSessionId) return true;
    }
    return false;
  }

  function settlePendingReport(removed: AutoBridgeState): void {
    if (!removed.pending) return;
    removed.pending = false;
    removed.deferred = undefined;
    removed.retryAfterRejectedDelivery = false;
    if (hasPendingWorkerReports(removed.leadSessionId)) return;
    try {
      deps.onLeadWorkerReportsSettled?.(removed.leadSessionId);
    } catch (err) {
      deps.log.warn('orca lead report settle listener failed', {
        leadSessionId: removed.leadSessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  function deletePendingReport(sessionId: string): void {
    const removed = autoBridge.get(sessionId);
    if (!removed) return;
    autoBridge.delete(sessionId);
    settlePendingReport(removed);
  }

  function clearRuntimeState(sessionId: string): void {
    deletePendingReport(sessionId);
    deps.clearManualInterrupt(sessionId);
    const provisional = provisionalDispatches.get(sessionId);
    if (provisional) {
      provisionalDispatches.delete(sessionId);
      provisional.resolveSettlement({ outcome: 'committed' });
    }
  }

  function captureWorkerTerminalTurn(sessionId: string): WorkerTerminalTurnCapture {
    const runtime = deps.getLiveSession(sessionId);
    return {
      sessionId,
      manualInterrupt: deps.getManualInterrupt(sessionId),
      autoBridgeIdentity: autoBridge.get(sessionId) ?? null,
      ...(runtime?.getTurnGeneration ? { runtime, turnGeneration: runtime.getTurnGeneration() } : {}),
    };
  }

  function noteWorkerProductTerminal(capture: WorkerTerminalTurnCapture | undefined): void {
    if (!capture?.runtime) return;
    const current = autoBridge.get(capture.sessionId);
    const previous = provisionalDispatches.get(capture.sessionId)?.previousPendingIdentity;
    const state = current === capture.autoBridgeIdentity ? current
      : previous === capture.autoBridgeIdentity ? previous : undefined;
    if (!state) return;
    state.productTerminal ??= {
      runtime: capture.runtime,
      turnGeneration: capture.turnGeneration,
    };
  }

  function rollbackPending(
    sessionId: string,
    current: AutoBridgeState,
    previous: AutoBridgeState | undefined,
  ): boolean {
    if (autoBridge.get(sessionId) !== current) return false;
    if (previous) {
      autoBridge.set(sessionId, previous);
      settlePendingReport(current);
    } else {
      deletePendingReport(sessionId);
    }
    return true;
  }

  async function markPendingReady(sessionId: string, current: AutoBridgeState): Promise<void> {
    if (autoBridge.get(sessionId) !== current) return;
    current.ready = true;
    const deferred = current.deferred;
    current.deferred = undefined;
    if (deferred) {
      await bridgeWorkerCompletion(sessionId, deferred, current);
    }
  }

  async function bridgeWorkerCompletion(
    sessionId: string,
    turn: { status: 'done' | 'error'; finalText: string; diagnostic?: string },
    state: AutoBridgeState | undefined,
  ): Promise<'accepted' | 'deferred' | 'rejected' | 'skipped'> {
    if (!state) return 'skipped';
    // A manual report may be awaiting host acceptance. Never hold the transition lock
    // across delivery: Lead acceptance can immediately dispatch another Worker turn.
    for (;;) {
      while (state.reportsInFlight.size) await Promise.all([...state.reportsInFlight]);
      const decision = await withWorkerTransition(state.workerId, async () => {
        if (autoBridge.get(sessionId) !== state || !state.pending) return 'skipped' as const;
        // A report can begin while this transition is queued behind another mutation.
        if (state.reportsInFlight.size) return 'wait' as const;
        if (!state.ready) {
          state.deferred = turn;
          return 'deferred' as const;
        }
        if (state.inFlight) return 'skipped' as const;
        state.inFlight = true;
        state.retryAfterRejectedDelivery = false;
        return 'send' as const;
      });
      if (decision === 'wait') continue;
      if (decision !== 'send') return decision;
      break;
    }
    const finalText = turn.finalText.trim() || state.capturedText.trim()
      || turn.diagnostic?.trim() || '(no output captured)';
    const header = turn.status === 'error'
      ? '[Auto-bridged: worker 异常终止]'
      : '[Auto-bridged: worker 已完成，系统自动回传结果]';
    let accepted = false;
    try {
      const note = turn.status === 'error'
        ? `\n\n(Host note: the Worker and its worktree are preserved. To retry in place, send_to_worker to session_id ${sessionId}. The Lead can review its model and decide whether to continue.)`
        : '';
      const report = `${header}\n\n${finalText}${note}`;
      accepted = (await (turn.status === 'error'
        ? deps.sendAutoBridgeToLead(state.leadSessionId, report, state.workerId, true)
        : deps.sendAutoBridgeToLead(state.leadSessionId, report, state.workerId))).accepted;
    } catch (err) {
      deps.log.warn('orca auto-bridge failed', {
        sessionId, err: err instanceof Error ? err.message : String(err),
      });
    }
    return withWorkerTransition(state.workerId, async () => {
      if (autoBridge.get(sessionId) !== state) return 'skipped';
      state.inFlight = false;
      if (accepted || !state.pending) {
        deletePendingReport(sessionId);
        return accepted ? 'accepted' : 'skipped';
      }
      state.retryAfterRejectedDelivery = true;
      return 'rejected';
    });
  }

  async function listQueuedWorkerFailures(leadSessionId: string, workerId: string): Promise<AgentInputQueuedMessage[]> {
    try {
      const snapshot = await deps.getSessionQueueSnapshot(leadSessionId);
      const busy = new Set([...snapshot.consumingClientIds, ...snapshot.steeringClientIds]);
      return snapshot.pendingQueue.filter(item => !busy.has(item.clientId)
        && isOrcaCollaborationInput(item) && item.origin.autoBridgeFailureWorkerId === workerId);
    } catch (error) {
      deps.log.warn('orca could not inspect queued worker failures', { leadSessionId, workerId });
      return [];
    }
  }

  async function withdrawQueuedWorkerFailures(
    leadSessionId: string,
    candidates: AgentInputQueuedMessage[],
    assertCurrent: AssertControlCurrent,
  ): Promise<WithdrawnWorkerFailureNotice[]> {
    if (!candidates.length) return [];
    try {
      await assertCurrent();
    } catch {
      return [];
    }
    const withdrawn: WithdrawnWorkerFailureNotice[] = [];
    for (const item of candidates) {
      try {
        if (item.origin?.kind !== 'orca' || !deps.removeQueuedMessage(leadSessionId, item.clientId, item)) continue;
        withdrawn.push({ queuedMessageId: item.clientId, text: (item.origin.displayText ?? item.text).slice(0, 1200) });
      } catch {
        deps.log.warn('orca could not withdraw a queued worker failure', { leadSessionId, clientId: item.clientId });
      }
    }
    return withdrawn;
  }

  async function manageWorkerReportQueue(
    identity: OrcaWorkerReportQueueIdentity,
    operation: OrcaWorkerReportOperation,
  ): Promise<OrcaWorkerReportQueueResult> {
    const fail = (error: string): OrcaWorkerReportQueueResult => ({ ok: false, error });
    const { leadSessionId, workerId, workerSessionId } = identity;
    const assertCurrent = await controlAuthority(leadSessionId);
    return withWorkerTransition(workerId, async (): Promise<OrcaWorkerReportQueueResult> => {
      await assertCurrent();
      const worker = (await deps.listWorkersByLead(leadSessionId))
        .find(row => row.id === workerId && row.sessionId === workerSessionId);
      if (!worker) return fail('Worker no longer belongs to this Lead.');
      const snapshot = await deps.getSessionQueueSnapshot(leadSessionId);
      const active = (await deps.listWorkersByLead(leadSessionId))
        .some(row => row.id === workerId && row.sessionId === workerSessionId);
      await assertCurrent();
      if (!active) return fail('Worker no longer belongs to this Lead.');
      const busy = new Set([...snapshot.consumingClientIds, ...snapshot.steeringClientIds]);
      const ownsReport = (item: AgentInputQueuedMessage): boolean =>
        isOrcaCollaborationInput(item) && item.origin.senderWorkerId === workerId
          && item.origin.autoBridgeFailureWorkerId === undefined;
      if (operation.action === 'list') {
        return { ok: true, messages: snapshot.pendingQueue.flatMap((item, index) =>
          ownsReport(item) ? [{
            queued_message_id: item.clientId,
            position: index + 1,
            content: (item.origin?.kind === 'orca' ? item.origin.displayText : undefined) ?? item.text,
            consuming: busy.has(item.clientId),
          }] : [],
        ) };
      }
      const ids = operation.action === 'merge' ? operation.ids : [operation.id];
      const selected = snapshot.pendingQueue.filter(item => ids.includes(item.clientId));
      if (!selected.length || selected.length !== ids.length || selected.some((item, index) =>
        item.clientId !== ids[index] || busy.has(item.clientId) || !ownsReport(item))) {
        return fail('These reports are no longer pending or do not belong to this Worker.');
      }
      const first = selected[0]!;
      const dispatchId = first.origin?.kind === 'orca' ? first.origin.reportDispatchId : undefined;
      const isSameDispatch = (item: AgentInputQueuedMessage): boolean =>
        ownsReport(item) && item.origin?.kind === 'orca' && item.origin.reportDispatchId === dispatchId;
      if (operation.action === 'cancel') {
        if (!snapshot.pendingQueue.some(item => item.clientId !== first.clientId && isSameDispatch(item))) {
          return fail('The final queued report for this dispatch must stay in the Lead queue. Update it instead.');
        }
        return deps.removeQueuedMessage(leadSessionId, first.clientId, first)
          ? { ok: true, queued_message_id: first.clientId } : fail('The report has changed.');
      }
      const next = rebuildQueuedOrcaWorkerMessage(first, operation.message, workerId, worker.role);
      const currentDispatch = autoBridge.get(workerSessionId)?.reportDispatchId;
      if (operation.action === 'merge' && next.origin?.kind === 'orca' && currentDispatch &&
        selected.some(item => item.origin?.kind === 'orca' && item.origin.reportDispatchId === currentDispatch)) {
        next.origin = { ...next.origin, reportDispatchId: currentDispatch };
      }
      const accepted = operation.action === 'merge'
        ? deps.mergeQueuedMessages?.(leadSessionId, ids, next, selected)
        : deps.replaceQueuedMessage(leadSessionId, first.clientId, next, first);
      return accepted ? { ok: true, queued_message_id: first.clientId }
        : fail('The reports changed or are not consecutive.');
    });
  }

  function uniqueWorkers(workers: OrcaWorkerRecordSnapshot[]): OrcaWorkerRecordSnapshot[] {
    const byId = new Map<string, OrcaWorkerRecordSnapshot>();
    for (const worker of workers) {
      byId.set(worker.id, worker);
    }
    return [...byId.values()];
  }

  async function resolveWorkerRef(
    callerLeadSessionId: string,
    ref: string,
  ): Promise<{
    ok: true;
    link: OrcaWorkerLinkSnapshot;
    worker: OrcaWorkerRecordSnapshot;
  } | {
    ok: false;
    errorCode: 'NOT_FOUND' | 'INTERNAL';
    message: string;
  }> {
    // worker_id 与 session_id 都当 opaque token 精确匹配，只在 caller 自己的 worker 列表内解析。
    const workers = await deps.listWorkersByLead(callerLeadSessionId);
    const matches = uniqueWorkers([
      ...workers.filter((worker) => worker.id === ref),
      ...workers.filter((worker) => worker.sessionId === ref),
    ]);
    if (matches.length === 0) {
      return { ok: false, errorCode: 'NOT_FOUND', message: `worker ${ref} not found` };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        errorCode: 'INTERNAL',
        message: `worker reference ${ref} matched multiple workers`,
      };
    }
    const worker = matches[0]!;
    return {
      ok: true,
      worker,
      link: {
        workerId: worker.id,
        teamId: worker.teamId,
        workerSessionId: worker.sessionId,
        leadSessionId: worker.leadSessionId,
      },
    };
  }

  function workerRefFailureForControl(
    ref: string,
    found: Extract<Awaited<ReturnType<typeof resolveWorkerRef>>, { ok: false }>,
  ): Extract<OrcaOkResult, { ok: false }> {
    if (found.errorCode === 'NOT_FOUND') {
      return { ok: false, errorCode: 'WORKER_NOT_FOUND', message: `worker ${ref} not found` };
    }
    return { ok: false, errorCode: found.errorCode, message: found.message };
  }

  async function rollbackAcceptedDispatchState(params: {
    sessionId: string;
    worker: OrcaWorkerRecordSnapshot;
    previousStatus: OrcaWorkerStatus;
    currentPending: AutoBridgeState | undefined;
    previousPending: AutoBridgeState | undefined;
    previousManualInterrupt: OrcaManualInterruptSnapshot | null;
  }): Promise<void> {
    if (!params.currentPending) return;
    const didRollbackPending = rollbackPending(params.sessionId, params.currentPending, params.previousPending);
    if (!didRollbackPending) return;

    if (!deps.getManualInterrupt(params.sessionId) && params.previousManualInterrupt) {
      deps.restoreManualInterrupt(params.sessionId, params.previousManualInterrupt);
    }
    const workers = await deps.listWorkersByLead(params.worker.leadSessionId);
    const currentWorker = workers.find((worker) => worker.id === params.worker.id);
    if (currentWorker?.status !== 'running') return;

    await deps.updateWorkerStatus(params.worker.id, params.previousStatus);
    deps.broadcastOrcaWorkerChanged(params.worker.leadSessionId);
  }

  function dispatchFailureFromThrown(err: unknown, meta: DispatchWorkerTaskParams['dispatchMeta']): CollabDispatchFailureOutcome {
    return {
      ...createHostSendFailure('SEND_FAILED', err instanceof Error ? err.message : String(err)),
      source: meta.source,
      context: meta.context,
    };
  }

  function sendToWorkerFailureFromDispatchOutcome(outcome: CollabDispatchFailureOutcome): Extract<SendToWorkerResult, { ok: false }> {
    if (outcome.kind === 'host-send') {
      const errorCode: SendToWorkerFailureCode = (() => {
        switch (outcome.code) {
          case 'SESSION_NOT_FOUND':
            return 'NOT_FOUND';
          case 'SESSION_RUNNING':
          // 凭证切换等待其它 Codex 会话空闲,同属"等会儿再试"语义。
          case 'CREDENTIAL_SWITCH_BUSY':
            return 'BUSY';
          case 'WORKDIR_MISSING':
          case 'LAZY_CREATE_FAILED':
          case 'REHYDRATE_FAILED':
          case 'HOST_NOT_READY':
          case 'SEND_FAILED':
            return 'AGENT_NOT_READY';
        }
      })();
      return {
        ok: false,
        errorCode,
        message: outcome.message,
      };
    }
    return {
      ok: false,
      errorCode: 'INTERNAL',
      message: outcome.message,
    };
  }

  async function dispatchWorkerTask(params: DispatchWorkerTaskParams, assertCurrent?: AssertControlCurrent, reserveOnly = false): Promise<DispatchWorkerTaskResult> {
    await assertCurrent?.();
    const link = await deps.getWorkerLinkBySessionId(params.targetSessionId);
    if (!link) {
      return {
        dispatched: false,
        dispatchOutcome: {
          ...createHostSendFailure('SESSION_NOT_FOUND', `worker session ${params.targetSessionId} not found in orca_workers`),
          source: params.dispatchMeta.source,
          context: params.dispatchMeta.context,
        },
      };
    }

    const workers = await deps.listWorkersByLead(link.leadSessionId);
    const target = workers.find((worker) => worker.sessionId === params.targetSessionId);
    if (!target) {
      return {
        dispatched: false,
        dispatchOutcome: {
          ...createHostSendFailure('SESSION_NOT_FOUND', `worker session ${params.targetSessionId} not found`),
          source: params.dispatchMeta.source,
          context: params.dispatchMeta.context,
        },
      };
    }

    await reserveWorkerDispatch(target.id);
    try {
      await assertCurrent?.();
      const deliveryAuthority = await deps.captureDeliveryAuthority?.(link.leadSessionId);
      await assertCurrent?.();
      let acceptedSnapshot:
        | {
            previousStatus: OrcaWorkerStatus;
            previousPending: AutoBridgeState | undefined;
            previousManualInterrupt: OrcaManualInterruptSnapshot | null;
          }
        | undefined;
      let currentPending: AutoBridgeState | undefined;
      let currentProvisional: ProvisionalDispatchState | undefined;
      const rollbackAccepted = async (): Promise<void> => {
        if (!acceptedSnapshot) return;
        const snapshot = acceptedSnapshot;
        let settled: ProvisionalDispatchState | undefined;
        let settlement: ProvisionalDispatchSettlement = { outcome: 'committed' };
        try {
          await withWorkerTransition(target.id, async () => {
            // Ownership is decided synchronously before rollback starts. Even if a later DB write
            // rejects, a waiter must wake against the runtime/manual identities already restored.
            const ownsRollback =
              currentPending !== undefined &&
              autoBridge.get(target.sessionId) === currentPending;
            try {
              await rollbackAcceptedDispatchState({
                sessionId: target.sessionId,
                worker: target,
                previousStatus: snapshot.previousStatus,
                currentPending,
                previousPending: snapshot.previousPending,
                previousManualInterrupt: snapshot.previousManualInterrupt,
              });
            } finally {
              if (
                currentProvisional &&
                provisionalDispatches.get(target.sessionId) === currentProvisional
              ) {
                provisionalDispatches.delete(target.sessionId);
                settled = currentProvisional;
                settlement = ownsRollback
                  ? {
                      outcome: 'rolled-back',
                      manualInterrupt: deps.getManualInterrupt(target.sessionId),
                    }
                  : { outcome: 'committed' };
              }
            }
          });
        } finally {
          settled?.resolveSettlement(settlement);
        }
      };
      const commitAccepted = async (): Promise<void> => {
        let settled: ProvisionalDispatchState | undefined;
        await withWorkerTransition(target.id, async () => {
          if (
            currentProvisional &&
            provisionalDispatches.get(target.sessionId) === currentProvisional
          ) {
            provisionalDispatches.delete(target.sessionId);
            settled = currentProvisional;
          }
        });
        settled?.resolveSettlement({ outcome: 'committed' });
      };
      const onAccepted = async (): Promise<void> => {
        // Fail closed: without a delivery guard, keep the round check instead of skipping it.
        const assertAcceptedCurrent = deliveryAuthority;
        try {
          // Acceptance can land after the caller's turn ended (queued item, cold resume).
          await assertAcceptedCurrent?.();
          await withWorkerTransition(target.id, async () => {
            const currentWorkers = await deps.listWorkersByLead(link.leadSessionId);
            const currentWorker = currentWorkers.find((worker) => worker.id === target.id);
            // The store lists only active teams and worker sessions: absence is a real
            // revocation (team ended / worker archived), not a stale turn.
            if (!currentWorker) throw new Error('worker no longer belongs to an active team');
            acceptedSnapshot = {
              previousStatus: currentWorker.status,
              previousPending: autoBridge.get(target.sessionId),
              previousManualInterrupt: deps.getManualInterrupt(target.sessionId),
            };
            deps.clearManualInterrupt(target.sessionId);
            currentPending = setPending(target.sessionId, {
              workerId: target.id,
              leadSessionId: link.leadSessionId,
            });
            let resolveSettlement!: (settlement: ProvisionalDispatchSettlement) => void;
            const settlement = new Promise<ProvisionalDispatchSettlement>((resolve) => {
              resolveSettlement = resolve;
            });
            currentProvisional = {
              currentPending,
              previousPendingIdentity: acceptedSnapshot.previousPending ?? null,
              previousManualInterrupt: acceptedSnapshot.previousManualInterrupt,
              settlement,
              resolveSettlement,
            };
            provisionalDispatches.set(target.sessionId, currentProvisional);
            await deps.updateWorkerStatus(target.id, 'running');
            deps.broadcastOrcaWorkerChanged(link.leadSessionId);
          });
          if (currentPending) await markPendingReady(target.sessionId, currentPending);
          await assertAcceptedCurrent?.();
        } catch (err) {
          try {
            await rollbackAccepted();
          } catch (rollbackErr) {
            deps.log.warn('orca accepted lifecycle rollback failed', {
              workerId: target.id,
              err: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
            });
          }
          throw new AcceptedCallbackDispatchCancelled(
            `Orca worker accepted lifecycle failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      };

      let result: DispatchWorkerMessageResult;
      const wasLiveBeforeDispatch = deps.getLiveSession(target.sessionId) !== null;
      try {
        // Runtime liveness is independent from the persisted worker status. After a restart a
        // running/error worker can be dormant too, and must rehydrate through the Worker-specific
        // path so its stored permission mode and Orca vendor options are preserved.
        if (!wasLiveBeforeDispatch && !reserveOnly) {
          await deps.resumeWorkerSession(target, link, assertCurrent ?? deliveryAuthority);
        }
        await assertCurrent?.();
        const dispatch = reserveOnly ? deps.reserveWorkerMessage : deps.dispatchWorkerMessage;
        if (!dispatch) throw new Error('worker reservation service unavailable');
        result = await dispatch({
          targetSessionId: params.targetSessionId,
          message: params.message,
          workerId: link.workerId,
          ...(params.delivery ? { delivery: params.delivery } : {}),
          ...(params.imagePaths ? { imagePaths: params.imagePaths } : {}),
          dispatchMeta: params.dispatchMeta,
          onAccepted,
          onAcceptedRollback: rollbackAccepted,
          onAcceptedCommit: commitAccepted,
          ...(reserveOnly ? { beforeReserve: assertCurrent, onReserved: assertCurrent } : {}),
        });
      } catch (err) {
        await rollbackAccepted();
        return {
          dispatched: false,
          dispatchOutcome: dispatchFailureFromThrown(err, params.dispatchMeta),
        };
      }

      if (!result.ok) {
        await rollbackAccepted();
        return {
          dispatched: false,
          dispatchOutcome: result.dispatchOutcome,
        };
      }

      if (result.mode === 'dispatched' || result.mode === 'steered') await commitAccepted();
      if (result.mode === 'queued') {
        return {
          dispatched: false,
          queued: true,
          dispatchOutcome: result.dispatchOutcome as CollabDispatchQueuedOutcome,
          agentKind: target.session.agentKind,
          wakeKind: 'queued',
          targetTitle: result.targetTitle ?? target.session.title,
          targetLastUserSendAt: result.targetLastUserSendAt,
          queuedMessageId: result.clientId,
          ...(result.steerFallbackReason ? { steerFallbackReason: result.steerFallbackReason } : {}),
        };
      }

      return {
        dispatched: true,
        dispatchOutcome: result.dispatchOutcome as CollabDispatchSuccessOutcome,
        agentKind: target.session.agentKind,
        wakeKind:
          result.mode === 'steered'
            ? 'steered'
            : wasLiveBeforeDispatch ? 'already-active' : 'resumed',
        targetTitle: result.targetTitle ?? target.session.title,
        targetLastUserSendAt: result.targetLastUserSendAt,
      };
    } finally {
      await releaseWorkerDispatch(target.id);
    }
  }

  async function sendToWorker(params: {
    callerLeadSessionId: string;
    targetSessionId: string;
    message: string;
    delivery?: 'queue' | 'steer';
    images?: string[];
  }, supplied?: AssertControlCurrent): Promise<SendToWorkerResult> {
    const assertCurrent = await controlAuthority(params.callerLeadSessionId, supplied);
    const resolved = await resolveWorkerRef(params.callerLeadSessionId, params.targetSessionId);
    await assertCurrent();
    if (!resolved.ok) {
      return {
        ok: false,
        errorCode: resolved.errorCode,
        message: resolved.errorCode === 'NOT_FOUND'
          ? `worker session ${params.targetSessionId} not found`
          : resolved.message,
      };
    }
    const callerWorker = resolved.worker;
    const staleFailures = callerWorker.status === 'error'
      ? await listQueuedWorkerFailures(params.callerLeadSessionId, callerWorker.id) : [];

    const dispatchResult = await dispatchWorkerTask({
      targetSessionId: callerWorker.sessionId,
      message: params.message,
      ...(params.delivery ? { delivery: params.delivery } : {}),
      ...(params.images ? { imagePaths: params.images } : {}),
      dispatchMeta: {
        source: 'maker-ipc/collab',
        context: `send_to_worker/${callerWorker.sessionId}/dispatch-worker-message`,
      },
    }, assertCurrent);

    if (!dispatchResult.dispatched && dispatchResult.queued !== true) {
      return sendToWorkerFailureFromDispatchOutcome(dispatchResult.dispatchOutcome);
    }

    const superseded = await withdrawQueuedWorkerFailures(params.callerLeadSessionId, staleFailures, assertCurrent);
    return {
      ok: true,
      ...(superseded.length ? { supersededFailureNotices: superseded } : {}),
      agentKind: dispatchResult.agentKind,
      wakeKind: dispatchResult.wakeKind,
      targetTitle: dispatchResult.targetTitle,
      targetLastUserSendAt: dispatchResult.targetLastUserSendAt,
      ...(dispatchResult.queued === true
        ? {
            queuedMessageId: dispatchResult.queuedMessageId,
            ...(dispatchResult.steerFallbackReason
              ? { steerFallbackReason: dispatchResult.steerFallbackReason }
              : {}),
          }
        : {}),
    };
  }

  async function idleWorker(
    params: { callerLeadSessionId: string; workerId: string; expectedStatus?: 'done' },
    opts?: { deferredRetry?: boolean; assertCurrent?: () => Promise<void> } | AssertControlCurrent,
  ): Promise<OrcaOkResult> {
    const options = typeof opts === 'function' ? { assertCurrent: opts } : opts;
    const assertCurrent = await controlAuthority(params.callerLeadSessionId, options?.assertCurrent);
    const found = await resolveWorkerRef(params.callerLeadSessionId, params.workerId);
    await assertCurrent();
    if (!found.ok) return workerRefFailureForControl(params.workerId, found);
    deps.cancelWorkerResume?.(found.worker.sessionId);

    const performIdle = async (
      current: Extract<Awaited<ReturnType<typeof resolveWorkerRef>>, { ok: true }>,
    ): Promise<OrcaOkResult> => {
      const { link, worker } = current;
      if (params.expectedStatus && worker.status !== params.expectedStatus) {
        return {
          ok: false,
          errorCode: 'WORKER_STATE_CHANGED',
          message: `worker ${params.workerId} is ${worker.status}, expected ${params.expectedStatus}`,
        };
      }
      if (worker.status === 'idle') {
        return { ok: false, errorCode: 'ALREADY_IDLE', message: `worker ${params.workerId} is already idle` };
      }
      if (params.expectedStatus && deps.getLiveSession(worker.sessionId)?.isTurnRunning()) {
        if (!options?.deferredRetry) deferredDoneAcknowledgements.set(worker.id, { assertDeliveryCurrent: await deps.captureDeliveryAuthority?.(params.callerLeadSessionId) });
        return {
          ok: false,
          errorCode: 'WORKER_STATE_CHANGED',
          message: `worker ${params.workerId} has an active turn`,
        };
      }
      if (params.expectedStatus && deps.hasSendToSessionLock(worker.sessionId)) {
        if (!options?.deferredRetry) deferredDoneAcknowledgements.set(worker.id, { assertDeliveryCurrent: await deps.captureDeliveryAuthority?.(params.callerLeadSessionId) });
        return {
          ok: false,
          errorCode: 'WORKER_STATE_CHANGED',
          message: `worker ${params.workerId} has a send in progress`,
        };
      }
      const pendingInput = params.expectedStatus ? await deps.hasPendingWorkerInput(worker.sessionId) : false;
      await assertCurrent();
      if (pendingInput) {
        return {
          ok: false,
          errorCode: 'WORKER_STATE_CHANGED',
          message: `worker ${params.workerId} has queued input`,
        };
      }

      await assertCurrent();
      const didIdle = params.expectedStatus
        ? await deps.markWorkerIdleIfStatus(worker.id, params.expectedStatus, assertCurrent)
        : (await deps.markWorkerIdle(worker.id, assertCurrent), true);
      await assertCurrent();
      if (!didIdle) {
        return {
          ok: false,
          errorCode: 'WORKER_STATE_CHANGED',
          message: `worker ${params.workerId} is no longer ${params.expectedStatus}`,
        };
      }
      const rollbackDoneAcknowledgement = async (): Promise<void> => {
        await deps.restoreWorkerDoneIfIdle(worker.id);
        deps.broadcastOrcaWorkerChanged(link.leadSessionId);
      };
      // Queue state can change while the DB CAS awaits I/O. Preserve newly queued
      // follow-ups before close, then use Session.closeIfIdle for atomic send/close ordering.
      if (params.expectedStatus && await deps.hasPendingWorkerInput(worker.sessionId)) {
        await rollbackDoneAcknowledgement();
        return {
          ok: false,
          errorCode: 'WORKER_STATE_CHANGED',
          message: `worker ${params.workerId} has queued input`,
        };
      }
      if (params.expectedStatus) {
        const didClose = await closeWorkerSessionIfIdleBestEffort(worker.sessionId, 'idleWorker');
        if (!didClose) {
          await rollbackDoneAcknowledgement();
          return {
            ok: false,
            errorCode: 'WORKER_STATE_CHANGED',
            message: `worker ${params.workerId} has an active turn`,
          };
        }
      }
      await assertCurrent();
      clearRuntimeState(worker.sessionId);
      if (!params.expectedStatus) {
        await closeWorkerSessionBestEffort(worker.sessionId, 'idleWorker', assertCurrent);
      }
      await assertCurrent();
      deferredDoneAcknowledgements.delete(worker.id);
      deps.broadcastOrcaWorkerChanged(link.leadSessionId);
      return { ok: true, workerId: worker.id };
    };

    if (!params.expectedStatus) return performIdle(found);

    return withWorkerTransition(found.worker.id, async () => {
      if ((activeWorkerDispatches.get(found.worker.id) ?? 0) > 0) {
        return {
          ok: false,
          errorCode: 'WORKER_STATE_CHANGED',
          message: `worker ${params.workerId} has a dispatch in progress`,
        };
      }
      const current = await resolveWorkerRef(params.callerLeadSessionId, params.workerId);
      if (!current.ok) return workerRefFailureForControl(params.workerId, current);
      await assertCurrent();
      return performIdle(current);
    });
  }

  async function archiveWorker(params: { callerLeadSessionId: string; workerId: string }, supplied?: AssertControlCurrent): Promise<OrcaOkResult> {
    const assertCurrent = await controlAuthority(params.callerLeadSessionId, supplied);
    const found = await resolveWorkerRef(params.callerLeadSessionId, params.workerId);
    await assertCurrent();
    if (!found.ok) return workerRefFailureForControl(params.workerId, found);
    const { link, worker } = found;
    const staleFailures = await listQueuedWorkerFailures(link.leadSessionId, worker.id);
    await assertCurrent();
    deps.cancelWorkerResume?.(worker.sessionId);

    clearRuntimeState(worker.sessionId);
    deferredDoneAcknowledgements.delete(worker.id);
    deps.forgetWorkerSession?.(worker.sessionId);
    await assertCurrent();
    await closeWorkerSessionBestEffort(worker.sessionId, 'archiveWorker', assertCurrent);
    await assertCurrent();
    await deps.archiveWorkerSession(worker.sessionId, assertCurrent);
    await assertCurrent();
    await deps.updateWorkerStatus(worker.id, 'done');
    deps.broadcastOrcaWorkerChanged(link.leadSessionId);
    const withdrawn = await withdrawQueuedWorkerFailures(link.leadSessionId, staleFailures, assertCurrent);
    return { ok: true, workerId: worker.id, ...(withdrawn.length ? { withdrawnFailureNotices: withdrawn.length } : {}) };
  }

  /** 排队消息 source 判定:worker 队列里 orca 条目只可能来自其 lead(通信拓扑为 Lead↔Worker)。 */
  function queuedMessageSource(item: AgentInputQueuedMessage): WorkerQueuedMessageSnapshot['source'] {
    if (item.origin?.kind === 'orca') return 'lead';
    if (item.origin?.kind === 'scheduler') return 'scheduler';
    return 'user';
  }

  /**
   * 队列目标:给了 workerRef 就是该 worker 的队列;省略时是调用方自己的队列
   * (调用方忙时对端的协同消息排在这里)。自身队列只开放协同(orca)条目。
   */
  async function resolveQueueTarget(
    callerLeadSessionId: string,
    workerRef: string | undefined,
  ): Promise<
    | { ok: true; sessionId: string; worker: OrcaWorkerRecordSnapshot | null }
    | { ok: false; errorCode: 'WORKER_NOT_FOUND' | 'INTERNAL'; message: string }
  > {
    if (workerRef === undefined) return { ok: true, sessionId: callerLeadSessionId, worker: null };
    const found = await resolveWorkerRef(callerLeadSessionId, workerRef);
    if (found.ok) return { ok: true, sessionId: found.worker.sessionId, worker: found.worker };
    return found.errorCode === 'NOT_FOUND'
      ? { ok: false, errorCode: 'WORKER_NOT_FOUND', message: `worker ${workerRef} not found` }
      : { ok: false, errorCode: 'INTERNAL', message: found.message };
  }

  function authorizeOrcaQueueItem(
    entry: AgentInputQueuedMessage,
    queuedMessageId: string,
    ownQueue: boolean,
  ): { ok: true } | { ok: false; message: string } {
    if (entry.origin?.kind === 'orca') return { ok: true };
    return {
      ok: false,
      message: ownQueue
        ? `queued message ${queuedMessageId} is not a collaboration message; user/scheduler queued messages cannot be changed`
        : `queued message ${queuedMessageId} was not sent by the lead; user/scheduler queued messages cannot be modified`,
    };
  }

  async function controlAuthority(leadSessionId: string, supplied?: AssertControlCurrent): Promise<AssertControlCurrent> {
    const assertCurrent = supplied ?? await deps.captureControlAuthority?.(leadSessionId) ?? (async () => {});
    await assertCurrent();
    return assertCurrent;
  }

  async function updateWorker(params: { callerLeadSessionId: string; workerId: string; role?: string; label?: string | null }, supplied?: AssertControlCurrent): Promise<UpdateWorkerResult> {
    const assertCurrent = await controlAuthority(params.callerLeadSessionId, supplied);
    const found = await resolveWorkerRef(params.callerLeadSessionId, params.workerId);
    await assertCurrent();
    if (!found.ok) return workerRefFailureForControl(params.workerId, found);
    const role = params.role?.trim();
    const label = typeof params.label === 'string' ? params.label.trim() || null : params.label;
    if ((params.role !== undefined && !role) || (params.role === undefined && params.label === undefined)) {
      return { ok: false, errorCode: 'INVALID_ARGS', message: 'provide a non-empty role or label patch' };
    }
    if (!deps.updateWorkerIdentity) return { ok: false, errorCode: 'INTERNAL', message: 'worker identity service unavailable' };
    await assertCurrent();
    const result = await deps.updateWorkerIdentity({ workerId: found.worker.id, ...(role !== undefined ? { role } : {}), ...(label !== undefined ? { label } : {}) });
    await assertCurrent();
    if (result.ok) deps.broadcastOrcaWorkerChanged(params.callerLeadSessionId);
    return result;
  }

  async function interruptWorker(params: { callerLeadSessionId: string; targetSessionId: string; message: string }, supplied?: AssertControlCurrent): Promise<InterruptWorkerResult> {
    const assertCurrent = await controlAuthority(params.callerLeadSessionId, supplied);
    const found = await resolveWorkerRef(params.callerLeadSessionId, params.targetSessionId);
    await assertCurrent();
    if (!found.ok) return workerRefFailureForControl(params.targetSessionId, found);
    if (!params.message.trim()) return { ok: false, errorCode: 'INVALID_ARGS', message: 'replacement message must not be empty' };
    if (!deps.reserveWorkerMessage || !deps.requestWorkerInterrupt) return { ok: false, errorCode: 'INTERNAL', message: 'worker interruption service unavailable' };
    const staleFailures = found.worker.status === 'error'
      ? await listQueuedWorkerFailures(params.callerLeadSessionId, found.worker.id) : [];
    const reserved = await dispatchWorkerTask({
      targetSessionId: found.worker.sessionId,
      message: params.message,
      dispatchMeta: { source: 'maker-ipc/collab', context: 'interrupt_worker' },
    }, assertCurrent, true);
    await assertCurrent();
    if (!reserved.dispatched && reserved.queued !== true) return sendToWorkerFailureFromDispatchOutcome(reserved.dispatchOutcome);
    if (reserved.queued !== true) return { ok: false, errorCode: 'INTERNAL', message: 'replacement was not reserved' };
    let stop: { stopOutcome: 'requested' | 'waiting-for-safe-point' | 'no-active-turn' | 'unsupported' | 'unconfirmed'; queuePaused: boolean };
    try {
      await assertCurrent();
      stop = await deps.requestWorkerInterrupt(found.worker.sessionId);
    } catch {
      stop = { stopOutcome: 'unconfirmed', queuePaused: deps.getWorkerQueuePaused?.(found.worker.sessionId) ?? false };
    }
    await assertCurrent();
    const superseded = await withdrawQueuedWorkerFailures(params.callerLeadSessionId, staleFailures, assertCurrent);
    return {
      ok: true, workerId: found.worker.id, agentKind: found.worker.session.agentKind,
      queuedMessageId: reserved.queuedMessageId, ...stop,
      ...(superseded.length ? { supersededFailureNotices: superseded } : {}),
    };
  }

  async function mergeWorkerQueuedMessages(params: { callerLeadSessionId: string; workerRef?: string; queuedMessageIds: string[]; message: string }, supplied?: AssertControlCurrent): Promise<MergeWorkerQueuedMessagesResult> {
    const assertCurrent = await controlAuthority(params.callerLeadSessionId, supplied);
    const target = await resolveQueueTarget(params.callerLeadSessionId, params.workerRef);
    await assertCurrent();
    if (!target.ok) return target;
    const ids = params.queuedMessageIds;
    if (!params.message.trim() || ids.length < 2 || new Set(ids).size !== ids.length) return { ok: false, errorCode: 'INVALID_ARGS', message: 'select at least two distinct consecutive messages and provide content' };
    const restored = await deps.ensureWorkerQueueRestored?.(target.sessionId);
    await assertCurrent();
    if (restored === false) return { ok: false, errorCode: 'INTERNAL', message: 'input queue restoration failed' };
    const snapshot = await deps.getSessionQueueSnapshot(target.sessionId);
    await assertCurrent();
    const selected = snapshot.pendingQueue.filter(entry => ids.includes(entry.clientId));
    const changed = async (): Promise<MergeWorkerQueuedMessagesResult> => {
      const current = await listWorkerQueuedMessages(params, assertCurrent);
      await assertCurrent();
      return { ok: false, errorCode: 'QUEUE_CHANGED', message: 'queue changed; inspect current messages before retrying', messages: current.ok ? current.messages : [] };
    };
    if (selected.length !== ids.length) return changed();
    const start = snapshot.pendingQueue.indexOf(selected[0]!);
    if (selected.some((entry, i) => snapshot.pendingQueue[start + i] !== entry || ids[i] !== entry.clientId)) return changed();
    if (selected.some(entry => snapshot.consumingClientIds.includes(entry.clientId))) return changed();
    if (!target.worker || selected.some(entry => entry.origin?.kind !== 'orca')) return changed();
    // Attachments and trusted reference snapshots cannot be silently dropped or rebound.
    if (selected.some(entry => entry.files?.length || entry.sessionRefs?.length)) return { ok: false, errorCode: 'INVALID_ARGS', message: 'messages containing attachments or session references cannot be merged' };
    const first = selected[0]!;
    const next = rebuildQueuedOrcaLeadMessage(first, params.message, target.worker.id);
    await assertCurrent();
    if (!deps.mergeQueuedMessages?.(target.sessionId, selected.map(entry => entry.clientId), next, selected)) return changed();
    await assertCurrent();
    const current = await listWorkerQueuedMessages(params, assertCurrent);
    await assertCurrent();
    return { ok: true, workerId: target.worker?.id ?? null, queuedMessageId: first.clientId, messages: current.ok ? current.messages : [] };
  }

  async function listWorkerQueuedMessages(params: {
    callerLeadSessionId: string;
    workerRef?: string;
  }, supplied?: AssertControlCurrent): Promise<ListWorkerQueuedMessagesResult> {
    const assertCurrent = await controlAuthority(params.callerLeadSessionId, supplied);
    const target = await resolveQueueTarget(params.callerLeadSessionId, params.workerRef);
    await assertCurrent();
    if (!target.ok) return target;
    const snapshot = await deps.getSessionQueueSnapshot(target.sessionId);
    await assertCurrent();
    const messages = snapshot.pendingQueue.map((item, index): WorkerQueuedMessageSnapshot => {
      const source = queuedMessageSource(item);
      // lead 条目回原始正文(displayText 缺失时回退带派发头的 text,可读性够诊断用);
      // 用户 / scheduler 条目回排队正文 —— 内容全可见,可操作性仍由 NOT_LEAD_MESSAGE 把关。
      const content = item.origin?.kind === 'orca'
        ? item.origin.displayText ?? item.text
        : item.text;
      return {
        queuedMessageId: item.clientId,
        position: index,
        // 自身队列里的协同条目来自对端(Lead 收到的是 Worker 回报),不是自己发的。
        source: target.worker === null && source === 'lead' ? 'worker' : source,
        content,
        consuming: snapshot.consumingClientIds.includes(item.clientId),
      };
    });
    return {
      ok: true,
      workerId: target.worker?.id ?? null,
      workerSessionId: target.sessionId,
      status: target.worker?.status ?? null,
      isWorking: snapshot.isWorking ?? deps.getLiveSession(target.sessionId)?.isTurnRunning() ?? false,
      willQueue: snapshot.willQueue ?? snapshot.pendingQueue.length > 0,
      queuePaused: snapshot.queuePaused ?? deps.getWorkerQueuePaused?.(target.sessionId) ?? false,
      messages: snapshot.inspectionMessages ?? messages,
    };
  }

  async function steerWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef?: string;
    queuedMessageId: string;
  }, supplied?: AssertControlCurrent): Promise<SteerWorkerQueuedMessageResult> {
    const assertCurrent = await controlAuthority(params.callerLeadSessionId, supplied);
    const target = await resolveQueueTarget(params.callerLeadSessionId, params.workerRef);
    await assertCurrent();
    if (!target.ok) return target;
    const ownQueue = target.worker === null;
    const controlled = await queueControl.steer({
      assertCurrent,
      sessionId: target.sessionId,
      queuedMessageId: params.queuedMessageId,
      authorize: (entry) => authorizeOrcaQueueItem(entry, params.queuedMessageId, ownQueue),
    });
    if (!controlled.ok) return mapWorkerQueueControlFailure(controlled, ownQueue);
    deps.log.info('orca queued message steer requested', {
      targetSessionId: target.sessionId,
      ownQueue,
      queuedMessageId: params.queuedMessageId,
      delivery: controlled.delivery,
    });
    return {
      ok: true,
      workerId: target.worker?.id ?? null,
      queuedMessageId: params.queuedMessageId,
      delivery: controlled.delivery,
      ...(controlled.delivery === 'queued' ? { reason: controlled.reason } : {}),
    };
  }

  async function moveWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef?: string;
    queuedMessageId: string;
    position: number;
  }, supplied?: AssertControlCurrent): Promise<MoveWorkerQueuedMessageResult> {
    const assertCurrent = await controlAuthority(params.callerLeadSessionId, supplied);
    const target = await resolveQueueTarget(params.callerLeadSessionId, params.workerRef);
    await assertCurrent();
    if (!target.ok) return target;
    const ownQueue = target.worker === null;
    const controlled = await queueControl.move({
      assertCurrent,
      sessionId: target.sessionId,
      queuedMessageId: params.queuedMessageId,
      position: params.position,
      authorize: (entry) => authorizeOrcaQueueItem(entry, params.queuedMessageId, ownQueue),
    });
    if (!controlled.ok) return mapWorkerQueueControlFailure(controlled, ownQueue);
    return {
      ok: true,
      workerId: target.worker?.id ?? null,
      queuedMessageId: params.queuedMessageId,
      position: controlled.position,
    };
  }

  async function updateWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef: string;
    queuedMessageId: string;
    message: string;
  }, supplied?: AssertControlCurrent): Promise<WorkerQueuedMessageControlResult> {
    const assertCurrent = await controlAuthority(params.callerLeadSessionId, supplied);
    const found = await resolveWorkerRef(params.callerLeadSessionId, params.workerRef);
    await assertCurrent();
    if (!found.ok) {
      return found.errorCode === 'NOT_FOUND'
        ? {
            ok: false,
            errorCode: 'WORKER_NOT_FOUND',
            message: `worker ${params.workerRef} not found`,
          }
        : { ok: false, errorCode: 'INTERNAL', message: found.message };
    }
    if (!params.message.trim()) return { ok: false, errorCode: 'INVALID_ARGS', message: 'queued message must not be empty' };
    const controlled = await queueControl.update({
      assertCurrent,
      sessionId: found.worker.sessionId,
      queuedMessageId: params.queuedMessageId,
      message: params.message,
      authorize: (entry) =>
        entry.origin?.kind === 'orca'
          ? { ok: true }
          : {
              ok: false,
              message: `queued message ${params.queuedMessageId} was not sent by the lead; user/scheduler queued messages cannot be modified`,
            },
      rebuild: (entry, message) => rebuildQueuedOrcaLeadMessage(entry, message, found.worker.id),
    });
    if (!controlled.ok) return mapWorkerQueueControlFailure(controlled);
    deps.log.info('orca lead updated queued worker message', {
      workerId: found.worker.id,
      workerSessionId: found.worker.sessionId,
      queuedMessageId: params.queuedMessageId,
    });
    return { ok: true, workerId: found.worker.id, queuedMessageId: params.queuedMessageId };
  }

  async function cancelWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef: string;
    queuedMessageId: string;
  }, supplied?: AssertControlCurrent): Promise<WorkerQueuedMessageControlResult> {
    const assertCurrent = await controlAuthority(params.callerLeadSessionId, supplied);
    const found = await resolveWorkerRef(params.callerLeadSessionId, params.workerRef);
    await assertCurrent();
    if (!found.ok) {
      return found.errorCode === 'NOT_FOUND'
        ? {
            ok: false,
            errorCode: 'WORKER_NOT_FOUND',
            message: `worker ${params.workerRef} not found`,
          }
        : { ok: false, errorCode: 'INTERNAL', message: found.message };
    }
    // coordinator.remove 仍负责 discard settle；公共 service 只统一定位、授权与竞态分类。
    const controlled = await queueControl.cancel({
      assertCurrent,
      sessionId: found.worker.sessionId,
      queuedMessageId: params.queuedMessageId,
      authorize: (entry) =>
        entry.origin?.kind === 'orca'
          ? { ok: true }
          : {
              ok: false,
              message: `queued message ${params.queuedMessageId} was not sent by the lead; user/scheduler queued messages cannot be modified`,
            },
    });
    if (!controlled.ok) return mapWorkerQueueControlFailure(controlled);
    deps.log.info('orca lead cancelled queued worker message', {
      workerId: found.worker.id,
      workerSessionId: found.worker.sessionId,
      queuedMessageId: params.queuedMessageId,
    });
    return { ok: true, workerId: found.worker.id, queuedMessageId: params.queuedMessageId };
  }

  function mapWorkerQueueControlFailure(
    failure: {
      ok: false;
      errorCode: string;
      message: string;
    },
    ownQueue = false,
  ): WorkerQueuedMessageFailure {
    return {
      ok: false,
      errorCode:
        failure.errorCode === 'NOT_AUTHORIZED'
          ? ownQueue ? 'NOT_ORCA_MESSAGE' : 'NOT_LEAD_MESSAGE'
          : (failure.errorCode as WorkerQueuedMessageFailureCode),
      message: failure.message,
    };
  }

  async function closeWorkerSessionBestEffort(sessionId: string, owner: string, assertCurrent?: AssertControlCurrent): Promise<void> {
    try {
      await deps.closeWorkerSession(sessionId, assertCurrent);
    } catch (err) {
      deps.log.warn(`${owner}: close worker session failed`, {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async function closeWorkerSessionIfIdleBestEffort(sessionId: string, owner: string): Promise<boolean> {
    try {
      return await deps.closeWorkerSessionIfIdle(sessionId);
    } catch (err) {
      deps.log.warn(`${owner}: close idle worker session failed`, {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
      return true;
    }
  }

  return {
    interruptWorker,
    updateWorker,
    mergeWorkerQueuedMessages,
    getWorkerQueueStatus: listWorkerQueuedMessages,
    dispatchWorkerTask,
    sendToWorker,
    idleWorker,
    manageWorkerReportQueue,
    archiveWorker,
    listWorkerQueuedMessages,
    updateWorkerQueuedMessage,
    cancelWorkerQueuedMessage,
    steerWorkerQueuedMessage,
    moveWorkerQueuedMessage,
    captureWorkerText(sessionId, text, opts) {
      const state = autoBridge.get(sessionId);
      if (!state?.pending || text.length === 0) return;
      state.capturedText = opts?.isFinal === true
        ? text.slice(-MAX_CAPTURED_TEXT)
        : (state.capturedText + text).slice(-MAX_CAPTURED_TEXT);
    },
    clearAutoBridgeState(sessionId) {
      clearRuntimeState(sessionId);
    },
    captureLocalWorkerReport(sessionId) {
      const state = autoBridge.get(sessionId);
      // Direct user turns have no Lead obligation. In particular, a late callback must
      // not look up and settle a new assignment that did not exist at capture time.
      if (!state) return async () => {};
      const runtime = deps.getLiveSession(sessionId);
      const generation = runtime?.getTurnGeneration?.();
      if (state.productTerminal && (
        state.productTerminal.runtime !== runtime
        || state.productTerminal.turnGeneration !== generation
      )) return async () => {};
      // Capture before delivery: an already-started final report may be accepted
      // after terminal capture or B's start and still belongs to A.
      let release!: () => void;
      const settled = new Promise<void>(resolve => { release = resolve; });
      state.reportsInFlight.add(settled);
      let finished = false;
      state.reportDispatchId ??= randomUUID();
      const finish: OrcaCapturedWorkerReport = async (accepted) => {
        if (finished) return;
        finished = true;
        try {
          await withWorkerTransition(state.workerId, async () => {
            const provisional = provisionalDispatches.get(sessionId);
            if (accepted && (autoBridge.get(sessionId) === state
              || provisional?.previousPendingIdentity === state)) settlePendingReport(state);
          });
        } finally {
          state.reportsInFlight.delete(settled);
          release();
        }
      };
      finish.dispatchId = state.reportDispatchId;
      return finish;
    },
    captureWorkerTerminalTurn,
    noteWorkerProductTerminal,
    hasPendingWorkerReports,
    async handleWorkerTurnStarted(sessionId) {
      const link = await deps.getWorkerLinkBySessionId(sessionId);
      if (!link) return;

      // 新 turn 开始意味着旧 done 状态已被取代,悬置的补确认不再有意义(#3153)。
      // 作废必须放在 transition 临界区内、running 提交之后:ack 的登记同样发生在
      // 临界区内,若在临界区外提前 delete,旧 done 的 ack 可以插队在 delete 之后、
      // running 提交之前重新登记(active-turn 守卫只看 live session,不看持久化
      // status 是否已推进),脏 entry 会存活到新 turn 的 terminal 边界被消费,
      // 绕过「done 保持到用户看到为止」的可见性语义直接 idle。
      await withWorkerTransition(link.workerId, async () => {
        const workers = await deps.listWorkersByLead(link.leadSessionId);
        const worker = workers.find((item) => item.id === link.workerId);
        if (!worker || worker.status === 'running') return;

        await deps.updateWorkerStatus(link.workerId, 'running');
        deps.broadcastOrcaWorkerChanged(link.leadSessionId);
      });
      // running 提交后旧 entry 已不可能被重新登记,此时清理才是可靠的。
      deferredDoneAcknowledgements.delete(link.workerId);
    },
    async handleWorkerTerminalTurn(params) {
      // The event adapter captures before it wakes queue drain or awaits the
      // turn-start sequencer. Direct callers fall back to an immediate capture.
      const capture =
        params.capture?.sessionId === params.sessionId
          ? params.capture
          : captureWorkerTerminalTurn(params.sessionId);
      noteWorkerProductTerminal(capture);
      let manualInterruptOwnership = capture.manualInterrupt;
      const autoBridgeAtEntry = capture.autoBridgeIdentity;
      const ownsRuntime = () => !capture.runtime || (
        deps.getLiveSession(params.sessionId) === capture.runtime
        && capture.runtime.getTurnGeneration?.() === capture.turnGeneration
      );
      const link = await deps.getWorkerLinkBySessionId(params.sessionId);
      if (!link) return;

      let retryAcknowledgeDone = false;
      let retryAuthority: (() => Promise<void>) | undefined;
      let manualInterruptSuppressed = false;
      for (;;) {
        const workers = await deps.listWorkersByLead(link.leadSessionId);
        const worker = workers.find((item) => item.id === link.workerId);
        let staleTerminal = false;
        let completionState: AutoBridgeState | undefined;
        let provisionalWait:
          | {
              settlement: Promise<ProvisionalDispatchSettlement>;
              capturedIdentity: 'previous' | 'current';
            }
          | undefined;
        await withWorkerTransition(link.workerId, async () => {
          const currentAutoBridge = autoBridge.get(params.sessionId) ?? null;
          const currentManualInterrupt = deps.getManualInterrupt(params.sessionId);
          const provisional = provisionalDispatches.get(params.sessionId);
          if (provisional) {
            if (
              autoBridgeAtEntry === provisional.previousPendingIdentity &&
              manualInterruptOwnership === provisional.previousManualInterrupt
            ) {
              provisionalWait = {
                settlement: provisional.settlement,
                capturedIdentity: 'previous',
              };
              return;
            }
            if (
              autoBridgeAtEntry === provisional.currentPending &&
              manualInterruptOwnership === currentManualInterrupt
            ) {
              provisionalWait = {
                settlement: provisional.settlement,
                capturedIdentity: 'current',
              };
              return;
            }
          }

          // A newer Lead assignment owns a different report identity; preserve that path.
          if (currentAutoBridge !== autoBridgeAtEntry) {
            staleTerminal = true;
            return;
          }
          if (!ownsRuntime()) {
            // Direct-user B can reuse A's report identity. Settle only A's obligation:
            // its old terminal must not write B's status or clear B's Stop/provisional state.
            const state = autoBridge.get(params.sessionId);
            if (state?.pending && !manualInterruptOwnership) completionState = state;
            else if (state) deletePendingReport(params.sessionId);
            return;
          }
          if (currentManualInterrupt !== manualInterruptOwnership) {
            staleTerminal = true;
            return;
          }
          if (!worker) {
            deferredDoneAcknowledgements.delete(link.workerId);
            clearRuntimeState(params.sessionId);
            return;
          }

          const state = autoBridge.get(params.sessionId);
          if (worker.status === 'done' || worker.status === 'error' || worker.status === 'idle') {
            if (state?.pending && (state.terminalObserved || state.retryAfterRejectedDelivery)) {
              completionState = state;
              return;
            }
            // (#3153) done 的回报 settle 会先于本 turn 终止落库,renderer「看到 done
            // 即 ack」在 active-turn 守卫处被拒后没有重试闭环,worker 会永久停在 done
            // (runtime/attention 悬置)。这里在该 turn 的 terminal 边界补一次收口;
            // 没登记过被拒确认的 done 保持原样(维持「done 保持到用户看到为止」语义)。
            retryAuthority = deferredDoneAcknowledgements.get(link.workerId)?.assertDeliveryCurrent;
            retryAcknowledgeDone =
              worker.status === 'done' && deferredDoneAcknowledgements.delete(link.workerId);
            clearRuntimeState(params.sessionId);
            return;
          }

          if (manualInterruptOwnership) {
            await deps.markWorkerIdle(link.workerId);
            deps.broadcastOrcaWorkerChanged(link.leadSessionId);
            clearRuntimeState(params.sessionId);
            manualInterruptSuppressed = true;
            return;
          }

          await deps.updateWorkerStatus(link.workerId, params.status);
          if (state) state.terminalObserved = true;
          deps.broadcastOrcaWorkerChanged(link.leadSessionId);
          if (state && !state.pending) clearRuntimeState(params.sessionId);
          else completionState = state;
        });

        if (provisionalWait) {
          // Commit/rollback needs the same transition lock. Wait only after releasing it, then
          // re-read durable/runtime state before deciding whether this captured terminal owns it.
          const settlement = await provisionalWait.settlement;
          if (
            provisionalWait.capturedIdentity === 'previous' &&
            settlement.outcome === 'rolled-back'
          ) {
            manualInterruptOwnership = settlement.manualInterrupt;
            continue;
          }
          if (
            provisionalWait.capturedIdentity === 'current' &&
            settlement.outcome === 'committed'
          ) {
            continue;
          }
          return;
        }
        if (staleTerminal) return;
        if (completionState) {
          await bridgeWorkerCompletion(params.sessionId, params, completionState);
          // Manual acceptance can win while terminal waits outside the lock.
          await withWorkerTransition(link.workerId, async () => {
            if (completionState && autoBridge.get(params.sessionId) === completionState && !completionState.pending) {
              // A new direct-user turn may also start while delivery waits outside the lock.
              if (ownsRuntime()) clearRuntimeState(params.sessionId);
              else deletePendingReport(params.sessionId);
            }
          });
        }
        break;
      }

      if (manualInterruptSuppressed && manualInterruptOwnership) {
        deps.log.info('worker manual interrupt: suppressed auto-bridge', {
          workerId: link.workerId,
          leadSessionId: link.leadSessionId,
          sessionId: params.sessionId,
          reason: manualInterruptOwnership.reason,
          status: params.status,
        });
      }
      if (!retryAcknowledgeDone) return;
      const acknowledged = await idleWorker(
        {
          callerLeadSessionId: link.leadSessionId,
          workerId: link.workerId,
          expectedStatus: 'done',
        },
        // 补收口重试被拒时不得重新登记,保证 fire-once(见 idleWorker 的 opts 注释)。
        { deferredRetry: true, assertCurrent: retryAuthority },
      ).catch((err): OrcaOkResult => ({ ok: false, errorCode: 'INTERNAL', message: err instanceof Error ? err.message : String(err) }));
      if (!acknowledged.ok) {
        deps.log.info('orca deferred done acknowledgement skipped', {
          workerId: link.workerId,
          leadSessionId: link.leadSessionId,
          sessionId: params.sessionId,
          errorCode: acknowledged.errorCode,
          message: acknowledged.message,
        });
      }
    },
  };
}
