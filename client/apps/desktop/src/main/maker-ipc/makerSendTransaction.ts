// Modified by the Kwork project.
import {
  AUTO_REVIEW_SOURCE_CONTENT,
  AUTO_REVIEW_USER_INTENT,
  CodexResumePreparationBlockedError,
  SessionRuntimeRetiredError,
  type AgentKind,
  type AutoReviewUserIntent,
  type Session,
  type SessionSendOptions,
  type SessionSendResult,
  type UserMessage,
} from '@cindy/maker-core';
import { QUOTA_EXCEEDED_ERROR_CODE } from '@cindy/maker-cc-manager';
import {
  CODEX_RESUME_NOT_READY_WIRE_MESSAGE,
} from '@cindy/maker-shared/agent-input-projection';

import {
  createHostSendFailure,
  type DesktopMakerSendResult,
  toCompatibleMakerSendResult,
  toDesktopSessionDispatchOutcome,
} from '../maker-host/send-outcome.js';
import { isCredentialModeSwitchBusyError } from '../maker-host/codex-credential-switch.js';
import { getAwbModelIdsSnapshot } from '../awb/modelCatalogSnapshot.js';
import { liveSessionNeedsModelRebuild } from '../awb/sessionModelStale.js';
import { isAwbBackedSession } from '../../shared/awbProfile.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  extractPlainText,
  prependHandoffToUserMessage,
  prependNoteToWireUserMessage,
  type HandoffWireMessage,
} from './agentHandoff.js';
import {
  buildMobileClientPromptNote,
  shouldPrependMobileClientPromptNote,
} from './mobileClientPromptNote.js';
import { getResolvedMainLocale } from '../i18n.js';
import { buildUiLanguageErrorNote, turnUiLanguageFromSendOpts } from './uiLanguageErrorNote.js';
import type { MakerSessionCreateOpts } from './sessionRequest.js';
import { CodexMessageForkPreparationError } from './sideChatForkOrigin.js';
import {
  restoreAutoReviewUserIntent,
  SCHEDULED_CONTINUATION_RECEIPT,
  SCHEDULED_MODES_CHANGED_MESSAGE,
  type AutoReviewHistoryMessage,
} from './autoReviewUserIntent.js';
import { mcpAppModelContext } from '../mcp-apps/runtime.js';

type CreateOpts = MakerSessionCreateOpts;

type IpcUserMessage =
  string | { type: 'user'; content: string | Array<{ type: string; [k: string]: unknown }> };

type MakerSendOptions = {
  /** coordinator 派发的用户原始消息内容，原样交给 Session 的 auto-review 意图来源。 */
  readonly [AUTO_REVIEW_SOURCE_CONTENT]?: UserMessage['content'];
  messageUuid?: string;
  userName?: string;
  throwOnStartFailure?: boolean;
  /** Host-owned per-turn lifecycle correlation; maker-core stamps it on AgentEvent. */
  turnAttemptToken?: number;
  /**
   * Legacy Continue hint retained for older controllers. Every accepted send now
   * acknowledges the old interrupted marker on the executor, including ordinary
   * input; controllers must never supply the acknowledgement timestamp.
   */
  ackInterruptedTurnOnDispatch?: boolean;
  signal?: AbortSignal;
  /**
   * scheduler 排队消息的来源标记(coordinator drain 透传,见 AgentInputSendOpts.origin)。
   * 打到 sess.send 的 origin(本轮 turnOrigin)并合进落库 user 消息 agentMeta.origin。
   */
  origin?: { kind: 'scheduler'; scheduleId: string; scheduleName: string; runId?: string };
  /**
   * 手机来源(coordinator 从队列项透传;**main 构造,不是 wire 输入**——直连 maker:send
   * 的客户端 sendOpts 在 sessionSendHandler 边界被剥掉,见那里的说明)。
   *
   * 必须认这一条:手机会话页所有发送都走 input:enqueue / input:steer,drain 派发时
   * 入队时的 async context 早已结束,只靠 isMobileClientInvoke() 实际读不到来源。
   */
  fromMobileClient?: boolean;
  /** Coordinator-stamped interface language. Direct wire values are stripped. */
  uiLanguage?: string;
  persistUserMessage?: {
    clientId?: unknown;
    content?: unknown;
    sdkSessionId?: unknown;
    delivery?: unknown;
    shouldBroadcast?: unknown;
    onPersisting?: unknown;
    onPersisted?: unknown;
    onPersistFailed?: unknown;
    /** Main-owned clear token captured before the accepted persistence await. */
    expectedClearBoundaryMs?: unknown;
    /** Main-owned input generation captured before async preparation. */
    expectedInputGeneration?: unknown;
    /**
     * 自动续跑标记(coordinator drain 透传,见 AgentInputQueuedMessage.autoResume)。
     * 合进落库 user 消息的 agentMeta.autoResume:renderer 据此隐藏气泡并渲染
     * 「已自动继续」,host 的 createDbMessage 据此跳过自动续跑额度充值。
     */
    autoResume?: unknown;
    /** 本次自动续跑的展示信息(合进 agentMeta.autoResumeInfo,供活动行 param 位与展开详情)。 */
    autoResumeInfo?: unknown;
    /** 自动续跑的来由(合进 agentMeta.autoResumeKind,renderer 据此换分隔条文案)。 */
    autoResumeKind?: unknown;
    /** Manual and automatic retries share the same durable recovery handoff. */
    recoveryCheckpoint?: unknown;
    /** 队列自动来源(只写入 agentMeta,不传给 maker-core 的 turn origin)。 */
    origin?: unknown;
  };
  /** Main-owned clear token used by the final vendor fence. */
  expectedClearBoundaryMs?: unknown;
  /** Main-owned input generation used by the final vendor fence. */
  expectedInputGeneration?: unknown;
};

export interface MakerSendTransactionSession {
  /** 权限切换在途 / 会话关闭中为 null：定时跟进按「模式不稳定」不派发。 */
  readonly stablePermissionModeState: Session['stablePermissionModeState'];
  id: string;
  agentKind: AgentKind;
  workDir: string;
  remoteHostId: string | null;
  /**
   * 运行时模型(wire 口径,可能被服务端规范化成 `-codex` 变体)。
   * 只用于「活着的会话与表里模型是否一致」的对账,见
   * `awb/sessionModelStale.ts`。
   */
  model?: string;
  /** Error sessions stay registered while their underlying handle cleanup is retried. */
  getStatus?(): 'active' | 'aborting' | 'closed' | 'error';
  isRuntimeRetired?(): boolean;
  isTurnRunning(): boolean;
  send(message: UserMessage | string, opts?: SessionSendOptions): Promise<SessionSendResult>;
}

export interface MakerSendTransactionLog {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
}

export interface MakerSendTransactionDeps {
  getSession(sessionId: string): MakerSendTransactionSession | undefined | null;
  closeSession(sessionId: string): Promise<void>;
  getSessionMeta(sessionId: string): Promise<{ title?: string } | null>;
  /** 授权历史：与原生上下文交接同一份按 clear / rewind 过滤的本地记录。 */
  readAutoReviewHistory(sessionId: string): Promise<AutoReviewHistoryMessage[]>;
  /** 会话当前落库的权限与计划模式（定时跟进派发前核验）。 */
  readScheduledPermissions(
    sessionId: string,
  ): Promise<{ permissionMode: string; planModeEnabled: boolean } | null>;
  ensureRemoteReadyForSessionStart(params: {
    session?: { agentKind: AgentKind; remoteHostId: string | null } | null;
    createOpts?: unknown;
    sessionId?: string | null;
  }): Promise<void>;
  checkWorkDirExists(
    sessionId: string,
    workingDir: string | undefined | null,
    agentKind: AgentKind | undefined,
    remoteHostId?: string | null,
    opts?: { suppressMissingBroadcast?: boolean },
  ): Promise<boolean>;
  /**
   * 读 DB 里既有会话的权威 working_dir(行不存在 → null)。lazy-create /
   * rehydrate 在 caller 传入的 workingDir 校验失败时用它兜底——输入队列崩溃
   * 快照等缓存的 createOpts 可能内嵌已被启动 sweep 改写掉的老路径。
   */
  readSessionWorkingDirFromDb(sessionId: string): Promise<string | null>;
  isOrcaMcpHydrated(sessionId: string): boolean;
  buildCreateOptsWithStderr(opts: CreateOpts): CreateOpts;
  synthesizeOrcaVendorOptionsFromDb(sessionId: string, opts: CreateOpts): Promise<boolean>;
  readSessionExtraDirsFromDb(sessionId: string): Promise<string[]>;
  withRehydrateCloseSuppressed<T>(sessionId: string, fn: () => Promise<T>): Promise<T>;
  bootstrapSession(opts: CreateOpts): Promise<{
    session: MakerSendTransactionSession;
    didInjectOrcaInstructions: boolean;
    didInjectProjectContext: boolean;
  }>;
  markOrcaRoleIfNeeded(
    sessionId: string,
    role: 'lead' | 'worker' | null | undefined,
  ): Promise<void>;
  broadcastSessionCreated(sessionId: string): void;
  prepareSendUserMessage(sessionId: string, message: unknown): Promise<IpcUserMessage>;
  /**
   * Direct device-link sends may carry OSS attachment references that need to
   * become local paths before normalization. Keep this after the transaction's
   * session/workdir preflight so rejected sends do not materialize local copies.
   */
  materializeDirectSendOssAttachments?: (
    sessionId: string,
    message: unknown,
    sendOpts: unknown,
  ) => Promise<{
    message: unknown;
    sendOpts: unknown;
    cleanupAfterAcceptance?: () => void;
    cleanupBeforeAcceptance?: () => void | Promise<void>;
    cleanupLocalMaterialization?: () => void | Promise<void>;
  }>;
  createDbMessage(
    sessionId: string,
    message: {
      clientId: string;
      role: 'user';
      content: unknown;
      agentMeta: Record<string, unknown>;
      createdAt?: number;
    },
    opts?: {
      shouldBroadcast?: () => boolean;
      expectedClearBoundaryMs?: number | null;
    },
  ): Promise<unknown>;
  /** Hide a user row that lost a clear race after accepted persistence. */
  rewindPersistedUserMessageAfterClear?: (sessionId: string, clientId: string) => Promise<void>;
  /** Check the clear token captured at the start of this send. */
  isClearBoundaryCurrent?: (
    sessionId: string,
    expected: number | null,
    expectedGeneration?: number,
  ) => boolean;
  /** 把 Pi 原生 user entry id 补到已落库的 Kwork user 行，供会话树恢复附件。 */
  linkPiUserEntry?(sessionId: string, clientId: string, piEntryId: string): Promise<boolean | void>;
  beforeDispatchDirectUserTurn?: (sessionId: string) => void | Promise<void>;
  /** Synchronous final fence immediately before Session.send enters vendor code. */
  assertBeforeVendorDispatch?: (sessionId: string, sendOpts: unknown) => void;
  onUndispatchedDirectUserTurn?: (sessionId: string) => void;
  ackInterruptedTurnDispatched?: (sessionId: string, endedAt: number) => void | Promise<void>;
  previewUserPrompt?(
    session: { id: string; agentKind?: unknown; workDir?: unknown },
    content: unknown,
    options: { source: string; clientId?: string },
  ): void;
  dispatchUserPromptPreview?(sessionId: string, clientId: string | undefined): void;
  commitUserPromptPreview?(sessionId: string, clientId: string | undefined): void;
  rollbackUserPromptPreview?(sessionId: string, clientId: string | undefined, source: string): void;
  isSessionRunningError(err: unknown): boolean;
  /**
   * lazy-create 与 Orca rehydrate 重建会话前,用 DB 行(真源)校正 createOpts。
   * renderer/队列里的 createOpts 可能残留旧 agentKind / 旧 resumeSessionId(agent
   * 切换后),AWB/SSH 会话更是根本不带可用的 resume 标识(本地只存 `awb:` 绑定,真
   * resume id 在 Server);不经此钩子就 spawn,会把消息发回旧引擎,或开出一条丢了
   * 全部上下文的新对话。此钩子读 sessions 行,原地覆写 agentKind/model/
   * resumeSessionId/providerId 等执行字段。undefined = 不校正(测试用)。
   */
  reconcileCreateOptsWithDb?(sessionId: string, createOpts: CreateOpts): Promise<void>;
  /**
   * 读该会话表里当前选中的模型(目录口径)。用于「活着的会话与表里模型
   * 是否一致」对账:AWB/SSH 切模型只写表,而会话进程在 Server 上常驻、模型启动时就
   * 定了,不重建就一直用旧模型跑(见 awb/sessionModelStale.ts)。
   * 返回 null / undefined = 读不到,本次不动。undefined 钩子 = 不启用(测试 harness)。
   */
  readSessionModelFromDb?(sessionId: string): Promise<string | null>;
  /**
   * 「软关」该会话(抑制 onClose 的重副作用,保住 worktree / 临时附件),让它落到
   * lazy-create 分支按表里模型重建 thread。与 Codex 鉴权模式切换那条
   * `prepareLocalCodexCredentialModeSwitch` 同一套抑制机制。
   */
  closeSessionForModelReconcile?(sessionId: string): Promise<void>;
  /**
   * session-agent-switch:turn 运行中登记的切换意图在**发送时刻**执行(先于
   * getSession——apply 会 close 旧引擎,随后本事务按 DB 新值 lazy-create 新引擎,
   * 交接注入走下面的 pending handoff 通道)。apply 内部自查 turn 空闲,仍在跑则
   * 保留意图本次不动。undefined = 不启用(测试最小 harness)。`scheduled` = 本次是
   * 自动任务的排队派发:不先恢复用户被自动任务暂时换掉的模型。
   */
  applyPendingAgentSwitch?(sessionId: string, options?: { scheduled?: boolean }): Promise<void>;
  /** 用户输入真正派发给引擎的那一刻:记下实际模型,只在模型变了时插一条分隔。 */
  onModelDispatched?(sessionId: string, clientId: string): void;
  /**
   * session-agent-switch:pending 交接读取(agentHandoff 注册表)。命中时把交接
   * 文本前置进 wire payload(不影响 persistUserMessage 落库显示内容),并在
   * dispatch 跨过不可逆边界(accepted)后 consume;未 accepted / 抛错保留 pending。
   */
  peekPendingHandoff?(sessionId: string): Promise<string | null>;
  consumePendingHandoff?(sessionId: string): void;
  /**
   * 计划对账:会话里若有待处理计划,返回一段只进 wire payload 的指示文本。
   * sealedTurnId 只用于已完成计划的一次性保护,跨过 accepted 后才消费。
   */
  peekPlanReconcileNote?(sessionId: string): Promise<{
    note: string;
    sealedTurnId?: string;
  } | null>;
  consumeSealedPlanReconcileNote?(sessionId: string, turnId: string): void | Promise<void>;
  /**
   * 目标状态说明:会话没有运行中的目标、上一条回复却仍以 goal_status 裁决块收尾时,
   * 返回一段只进 wire payload 的说明(见 goal-host/inactiveNote.ts);无需注入返回 null。
   */
  peekGoalInactiveNote?(sessionId: string): Promise<string | null>;
  /**
   * 本次调用是否来自手机控制端(缺省 = 否)。**纯体验分流,不是安全判据。**
   *
   * 注入而非直接 import `isMobileControllerInvoke`,是为了可单测(同
   * newMakerWorktreePreferenceHandler 把 isDeviceLinkInvoke 做成 deps 的写法)。
   *
   * ⚠️ 判据里的平台值是**对端设备在 hello 帧自报**的(经 presence 广播进本机缓存),
   * 本仓没有服务端校验 —— 一台改过的同账号已配对设备可以声称自己是手机。它的唯一
   * 后果是多追加一段体验说明,所以够用;但不得据它放行权限或跳过任何校验。
   * 完整可信度说明见 device-link/invoke-context.ts。
   */
  isMobileClientInvoke?(): boolean;
  log: MakerSendTransactionLog;
}

export interface MakerSendTransaction {
  rehydrateActiveOrcaSessionIfNeeded(sessionId: string, createOpts: CreateOpts): Promise<ResolveSessionResult | undefined>;
  sendToAgentAccepted(
    sessionId: unknown,
    message: unknown,
    createOpts?: unknown,
    sendOpts?: unknown,
  ): Promise<DesktopMakerSendResult>;
}

type ResolveSessionResult =
  | { kind: 'session'; session: MakerSendTransactionSession }
  | { kind: 'failure'; result: DesktopMakerSendResult };

function readPersistUserMessageOption(sendOpts: MakerSendOptions): {
  clientId: string;
  content: unknown;
  sdkSessionId?: string;
  delivery?: 'turn' | 'steer';
  autoResume?: boolean;
  autoResumeInfo?: Record<string, unknown>;
  autoResumeKind?: 'awb-quota';
  recoveryCheckpoint?: Record<string, unknown>;
  origin?: Record<string, unknown>;
  shouldBroadcast?: () => boolean;
  onPersisting?: () => void;
  onPersisted?: () => void | Promise<void>;
  onPersistFailed?: () => void;
  expectedClearBoundaryMs?: number | null;
  expectedInputGeneration?: number;
} | null {
  const persist = sendOpts.persistUserMessage;
  if (!persist || typeof persist.clientId !== 'string') return null;
  return {
    clientId: persist.clientId,
    content: persist.content,
    ...(typeof persist.sdkSessionId === 'string' ? { sdkSessionId: persist.sdkSessionId } : {}),
    ...(persist.autoResume === true ? { autoResume: true as const } : {}),
    ...(persist.autoResumeInfo && typeof persist.autoResumeInfo === 'object'
      ? { autoResumeInfo: persist.autoResumeInfo as Record<string, unknown> }
      : {}),
    ...(persist.autoResumeKind === 'awb-quota' ? { autoResumeKind: 'awb-quota' as const } : {}),
    ...(persist.recoveryCheckpoint && typeof persist.recoveryCheckpoint === 'object'
      ? { recoveryCheckpoint: persist.recoveryCheckpoint as Record<string, unknown> }
      : {}),
    ...(persist.origin && typeof persist.origin === 'object' && !Array.isArray(persist.origin)
      ? { origin: persist.origin as Record<string, unknown> }
      : {}),
    ...(persist.delivery === 'turn' || persist.delivery === 'steer'
      ? { delivery: persist.delivery }
      : {}),
    ...(typeof persist.shouldBroadcast === 'function'
      ? { shouldBroadcast: persist.shouldBroadcast as () => boolean }
      : {}),
    ...(typeof persist.onPersisting === 'function'
      ? { onPersisting: persist.onPersisting as () => void }
      : {}),
    ...(typeof persist.onPersisted === 'function'
      ? { onPersisted: persist.onPersisted as () => void | Promise<void> }
      : {}),
    ...(typeof persist.onPersistFailed === 'function'
      ? { onPersistFailed: persist.onPersistFailed as () => void }
      : {}),
    ...(persist.expectedClearBoundaryMs === null ||
    (typeof persist.expectedClearBoundaryMs === 'number' &&
      Number.isFinite(persist.expectedClearBoundaryMs) &&
      persist.expectedClearBoundaryMs >= 0)
      ? { expectedClearBoundaryMs: persist.expectedClearBoundaryMs as number | null }
      : {}),
    ...(typeof persist.expectedInputGeneration === 'number' &&
    Number.isSafeInteger(persist.expectedInputGeneration) &&
    persist.expectedInputGeneration >= 0
      ? { expectedInputGeneration: persist.expectedInputGeneration }
      : {}),
  };
}

function normalizeExpectedClearBoundary(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  return undefined;
}

function normalizeExpectedInputGeneration(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return undefined;
  return value;
}

function containsManagedAttachment(value: unknown): boolean {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false;
    try {
      return containsManagedAttachment(JSON.parse(trimmed) as unknown);
    } catch {
      return false;
    }
  }
  if (Array.isArray(value)) {
    return value.some((item) => {
      if (typeof item !== 'object' || item === null) return false;
      const block = item as Record<string, unknown>;
      return (
        block.type === 'image' || block.type === 'file' || containsManagedAttachment(block.content)
      );
    });
  }
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    (Array.isArray(record.images) && record.images.length > 0) ||
    (Array.isArray(record.files) && record.files.length > 0) ||
    containsManagedAttachment(record.content)
  );
}

/**
 * 普通 maker:send 的产品事务。
 *
 * 保持老链路 lazy-create 语义：第一次发送时才 spawn SDK；调用方可带 createOpts，
 * 让事务在内存里找不到 session 时创建或恢复会话。
 *
 * 事务契约：只有返回 accepted=true 才表示 vendor dispatch 已跨过不可逆边界。
 * lazy-create 失败、cwd 缺失、附件归一化失败、throwOnStartFailure 下的 vendor
 * turn/start 失败、或输入队列关闭，都必须在 accepted=true 前拒绝或返回
 * accepted=false，让调用方按未派发状态回滚。不要新增“先 emit error 再静默
 * return”的路径，除非同步更新 queue / bubble / DB / dispatch 状态协议。
 */
/** 派发前总耗时超过它才记分段日志,正常发送不刷屏。 */
const SLOW_PRE_DISPATCH_MS = 250;

/**
 * 发送事务的分段计时:从进入事务到 vendor 派发前每一段花了多久。界面上「正在处理」
 * 要等这些全部走完,慢在哪一段只有这里看得到。
 */
function createSendPhaseTimer() {
  const startedAt = performance.now();
  let last = startedAt;
  const phases: Record<string, number> = {};
  return {
    mark(name: string): void {
      const now = performance.now();
      phases[name] = (phases[name] ?? 0) + Math.round(now - last);
      last = now;
    },
    report(log: MakerSendTransactionLog, sessionId: string): void {
      const totalMs = Math.round(performance.now() - startedAt);
      if (totalMs < SLOW_PRE_DISPATCH_MS) return;
      log.info('send: slow pre-dispatch phases', { sessionId, totalMs, ...phases });
    },
  };
}

export function createMakerSendTransaction(deps: MakerSendTransactionDeps): MakerSendTransaction {
  async function loadExtraDirsIfNeeded(
    sessionId: string,
    opts: CreateOpts,
    source: 'lazy-create' | 'active-orca-rehydrate',
  ): Promise<void> {
    if (opts.extraDirs !== undefined) return;
    try {
      const row = await deps.readSessionExtraDirsFromDb(sessionId);
      if (row.length > 0) opts.extraDirs = row;
    } catch (err) {
      deps.log.warn(`${source}: read extra_dirs from DB failed (non-fatal)`, {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * workDir 校验 + DB 权威值兜底。caller 传入的 createOpts.workingDir 可能是
   * 缓存的陈旧值(典型:输入队列崩溃快照在启动 sweep 改写 DB 之前入的库,
   * 回放时仍内嵌老路径,2026-07-20 实报)——校验失败时读 DB 行的 working_dir
   * 重试,通过则就地采纳进 createOpts(后续 bootstrap 用新 cwd spawn)。
   * 存在兜底候选时首检静默,避免"先弹错误横幅再静默成功"的假错误。
   */
  async function ensureWorkDirWithDbFallback(
    sessionId: string,
    createOpts: CreateOpts,
  ): Promise<boolean> {
    const dbDir = await deps.readSessionWorkingDirFromDb(sessionId).catch(() => null);
    const fallbackDir = dbDir && dbDir !== createOpts.workingDir ? dbDir : null;
    const ok = fallbackDir
      ? await deps.checkWorkDirExists(
          sessionId,
          createOpts.workingDir,
          createOpts.agentKind,
          createOpts.remoteHostId,
          { suppressMissingBroadcast: true },
        )
      : await deps.checkWorkDirExists(
          sessionId,
          createOpts.workingDir,
          createOpts.agentKind,
          createOpts.remoteHostId,
        );
    if (ok) return true;
    if (!fallbackDir) return false;
    const okDb = await deps.checkWorkDirExists(
      sessionId,
      fallbackDir,
      createOpts.agentKind,
      createOpts.remoteHostId,
    );
    if (!okDb) return false;
    deps.log.info('send: adopted DB working_dir over stale caller createOpts', {
      sessionId,
      staleWorkingDir: createOpts.workingDir,
      workingDir: fallbackDir,
    });
    createOpts.workingDir = fallbackDir;
    return true;
  }

  async function rehydrateActiveOrcaSession(
    sessionId: string,
    createOpts: CreateOpts,
  ): Promise<ResolveSessionResult> {
    const okRehydrate = await ensureWorkDirWithDbFallback(sessionId, createOpts);
    if (!okRehydrate) {
      return {
        kind: 'failure',
        result: toCompatibleMakerSendResult(
          createHostSendFailure(
            'WORKDIR_MISSING',
            `working directory is missing for session ${sessionId}`,
          ),
        ),
      };
    }
    await loadExtraDirsIfNeeded(sessionId, createOpts, 'active-orca-rehydrate');
    try {
      // 重建 = close + bootstrap,和 lazy-create 一样要先按 DB 行补齐 resume 等执行字段。
      // 漏了这步,对话中途由 AI 自己 start_team 开协同的 Lead 下一条消息会开成全新对话
      // (AWB 会话 createOpts 里只有 `awb:` 绑定,resume id 要从 Server 取)。
      // 放在 close 之前:校正失败时旧会话还在,本次按 REHYDRATE_FAILED 报错而不是丢上下文。
      await deps.reconcileCreateOptsWithDb?.(sessionId, createOpts);
      const session = await deps.withRehydrateCloseSuppressed(sessionId, async () => {
        await deps.closeSession(sessionId);
        // close 后重新 bootstrap，避免旧 SDK handle 缺 Orca MCP vendorOptions。
        const {
          session: newSess,
          didInjectOrcaInstructions,
          didInjectProjectContext,
        } = await deps.bootstrapSession(createOpts);
        await deps.markOrcaRoleIfNeeded(newSess.id, createOpts.orcaRole);
        deps.log.info('send: rehydrate active Orca session with MCP vendorOptions', {
          sessionId,
          agentKind: createOpts.agentKind,
          usedOrcaInstructions: didInjectOrcaInstructions,
          usedProjectContext: didInjectProjectContext,
          extraDirsCount: createOpts.extraDirs?.length ?? 0,
        });
        return newSess;
      });
      return { kind: 'session', session };
    } catch (err) {
      if (isCredentialModeSwitchBusyError(err)) {
        // 不映射成 SESSION_RUNNING:那会命中输入协调器的静默无限重试(250ms 一次),
        // 用户看到消息永远排队(2026-07-03 实报)。CREDENTIAL_SWITCH_BUSY 由协调器
        // 转成**可见等待态**(队首保留 + 挡路会话 turn 结束自动重发,可从队列删除
        // 取消);busySessionIds 供事件驱动唤醒与 renderer 展示挡路会话。
        return {
          kind: 'failure',
          result: toCompatibleMakerSendResult(
            createHostSendFailure('CREDENTIAL_SWITCH_BUSY', err.message, {
              busySessionIds: err.sessionIds,
            }),
          ),
        };
      }
      if (err instanceof CodexResumePreparationBlockedError) {
        deps.log.warn('send: Codex resume preparation blocked during rehydrate', {
          sessionId,
          error: err.message,
        });
        return {
          kind: 'failure',
          result: toCompatibleMakerSendResult(
            createHostSendFailure('REHYDRATE_FAILED', CODEX_RESUME_NOT_READY_WIRE_MESSAGE),
          ),
        };
      }
      return {
        kind: 'failure',
        result: toCompatibleMakerSendResult(
          createHostSendFailure(
            'REHYDRATE_FAILED',
            err instanceof Error ? err.message : 'rehydrate failed',
          ),
        ),
      };
    }
  }

  async function lazyCreateSession(
    sessionId: string,
    createOpts: CreateOpts,
  ): Promise<ResolveSessionResult> {
    const okLazy = await ensureWorkDirWithDbFallback(sessionId, createOpts);
    if (!okLazy) {
      return {
        kind: 'failure',
        result: toCompatibleMakerSendResult(
          createHostSendFailure(
            'WORKDIR_MISSING',
            `working directory is missing for session ${sessionId}`,
          ),
        ),
      };
    }
    await deps.synthesizeOrcaVendorOptionsFromDb(sessionId, createOpts);
    await loadExtraDirsIfNeeded(sessionId, createOpts, 'lazy-create');
    try {
      const {
        session: lazySess,
        didInjectOrcaInstructions,
        didInjectProjectContext,
      } = await deps.bootstrapSession(createOpts);
      await deps.markOrcaRoleIfNeeded(lazySess.id, createOpts.orcaRole);
      deps.broadcastSessionCreated(lazySess.id);
      deps.log.info('send: lazy create-session', {
        sessionId,
        agentKind: createOpts.agentKind,
        model: createOpts.model,
        fastMode: createOpts.fastMode ?? 'default',
        usedOrcaInstructions: didInjectOrcaInstructions,
        usedProjectContext: didInjectProjectContext,
        extraDirsCount: createOpts.extraDirs?.length ?? 0,
      });
      return { kind: 'session', session: lazySess };
    } catch (err) {
      if (isCredentialModeSwitchBusyError(err)) {
        // 不映射成 SESSION_RUNNING:那会命中输入协调器的静默无限重试(250ms 一次),
        // 用户看到消息永远排队(2026-07-03 实报)。CREDENTIAL_SWITCH_BUSY 由协调器
        // 转成**可见等待态**(队首保留 + 挡路会话 turn 结束自动重发,可从队列删除
        // 取消);busySessionIds 供事件驱动唤醒与 renderer 展示挡路会话。
        return {
          kind: 'failure',
          result: toCompatibleMakerSendResult(
            createHostSendFailure('CREDENTIAL_SWITCH_BUSY', err.message, {
              busySessionIds: err.sessionIds,
            }),
          ),
        };
      }
      if (err instanceof CodexResumePreparationBlockedError) {
        deps.log.warn('send: Codex resume preparation blocked during lazy create', {
          sessionId,
          error: err.message,
        });
        return {
          kind: 'failure',
          result: toCompatibleMakerSendResult(
            createHostSendFailure('LAZY_CREATE_FAILED', CODEX_RESUME_NOT_READY_WIRE_MESSAGE),
          ),
        };
      }
      const message = err instanceof Error ? err.message : 'lazy create failed';
      if (message.includes(QUOTA_EXCEEDED_ERROR_CODE)) {
        // AWB Server 在第一轮就把 query/start 拒了(额度用尽)。Maker 侧那个半成品
        // 会话已经登记、且 turn 还挂在 in-flight 上,留着它 listActive() 会一直报
        // isTurnRunning —— 界面停在"运行中"、发送键变成停止键,而实际什么都没在跑。
        // 这条路没有任何可续的东西,直接收掉。
        await deps.closeSession(sessionId).catch((closeError: unknown) => {
          deps.log.warn('send: closing session after quota rejection failed', {
            sessionId,
            error: closeError instanceof Error ? closeError.message : String(closeError),
          });
        });
      }
      return {
        kind: 'failure',
        result: toCompatibleMakerSendResult(
          createHostSendFailure('LAZY_CREATE_FAILED', message),
        ),
      };
    }
  }

  async function rehydrateActiveOrcaSessionIfNeeded(
    sessionId: string,
    options: CreateOpts,
  ): Promise<ResolveSessionResult | undefined> {
    if (deps.isOrcaMcpHydrated(sessionId)) return;
    const session = deps.getSession(sessionId);
    if (!session || session.isTurnRunning()) return;
    const createOpts = deps.buildCreateOptsWithStderr({ ...options, id: sessionId });
    if (!(await deps.synthesizeOrcaVendorOptionsFromDb(sessionId, createOpts))) return;
    // Completion of the database read may coincide with a turn or instance change.
    if (deps.getSession(sessionId) !== session || session.isTurnRunning()) return;
    return rehydrateActiveOrcaSession(sessionId, createOpts);
  }

  return {
    rehydrateActiveOrcaSessionIfNeeded,
    async sendToAgentAccepted(
      sessionId,
      message,
      createOpts,
      sendOpts,
    ): Promise<DesktopMakerSendResult> {
      if (typeof sessionId !== 'string') throwIpcError('INVALID_PARAMS', 'sessionId required');
      const phases = createSendPhaseTimer();
      // session-agent-switch:pending 切换在发送时刻生效(用户语义:「消息真正发出
      // 去时才切」)。必须在 getSession 之前——apply 会 close 旧引擎的 live session,
      // 让下方走 lazy-create 按 DB 新值 spawn 新引擎。
      const requestedOpts = (sendOpts ?? {}) as MakerSendOptions;
      const scheduled = (requestedOpts.persistUserMessage?.origin as { kind?: unknown } | undefined)?.kind === 'scheduler' ||
        requestedOpts.origin?.kind === 'scheduler';
      await deps.applyPendingAgentSwitch?.(sessionId, scheduled ? { scheduled: true } : undefined);
      let sess = deps.getSession(sessionId);
      const resumeRetiredRuntime = sess?.isRuntimeRetired?.() === true;
      if (resumeRetiredRuntime) {
        await deps.withRehydrateCloseSuppressed(sessionId, () => deps.closeSession(sessionId));
        sess = undefined;
      }
      // Maker keeps a failed Session registered until its real handle cleanup
      // succeeds. It is not a reusable send target: route it through the
      // existing lazy bootstrap path so Maker.createSession() can retry close
      // and rebuild the handle before dispatching the message.
      if (sess?.getStatus?.() === 'error' || sess?.getStatus?.() === 'closed') {
        deps.log.info('send: dead session requires recovery before dispatch', {
          sessionId,
          status: sess.getStatus?.(),
        });
        sess = undefined;
      }
      if (sess?.isTurnRunning()) {
        throwIpcError('SESSION_RUNNING', `Session ${sessionId} is already running a turn`);
      }
      // sessionId 必须显式带上:live 快照与 createOpts 都不保证有 id,而 AWB 的
      // 会话绑定只认它。
      await deps.ensureRemoteReadyForSessionStart({ session: sess, createOpts, sessionId });
      phases.mark('remoteReady');

      // 「模型已切、会话还活着」对账(Claude / Codex 共用)。AWB/SSH 切模型只写
      // sessions 表、靠「下次 spawn 的 createOpts 带上」生效,但会话进程在 Server 上
      // 常驻、模型启动时就定了,桌面这头的会话对象还活着时下次 send 直接复用:
      // Claude 被 cc-mgr 空闲回收后由 Server 按旧启动参数 resume,Codex thread 不回收,
      // 两者都会一直拿旧模型跑(见 awb/sessionModelStale.ts)。
      //
      // 只对 AWB/SSH-backed 会话生效:本机会话切模型时直接 `maker.setModel`,进程本就是
      // 新的,不必也不该在此重建(还能避开 wire 规范化差异带来的误判)。
      //
      // 处理方式是「软关该会话」而不是把新模型热推给进程:关闭后本次 send 落到
      // 下方 lazy-create,按表里模型重建(resume 从磁盘恢复历史,上下文不丢);
      // 也避开 turn 中途热切带来的跨计费风险。
      if (
        sess &&
        isAwbBackedSession(sess.workDir, sess.remoteHostId) &&
        deps.readSessionModelFromDb &&
        deps.closeSessionForModelReconcile
      ) {
        const desiredModel = await deps.readSessionModelFromDb(sessionId).catch(() => null);
        if (
          liveSessionNeedsModelRebuild({
            liveModel: sess.model,
            desiredModel,
            catalogIds: getAwbModelIdsSnapshot(sess.agentKind),
          })
        ) {
          deps.log.info('send: rebuilding session whose live model drifted from the table', {
            sessionId,
            agentKind: sess.agentKind,
            liveModel: sess.model ?? null,
            model: desiredModel,
          });
          await deps.closeSessionForModelReconcile(sessionId);
          // close 后原位摘除;下方 `!sess` 分支统一走 lazy-create(与 dead-session
          // recovery 同一条路,不另起一套 bootstrap)。
          sess = undefined;
        }
      }
      phases.mark('modelReconcile');

      if (sess) {
        const ok = await deps.checkWorkDirExists(
          sessionId,
          sess.workDir,
          sess.agentKind,
          sess.remoteHostId,
        );
        if (!ok) {
          return toCompatibleMakerSendResult(
            createHostSendFailure(
              'WORKDIR_MISSING',
              `working directory is missing for session ${sessionId}`,
            ),
          );
        }
        if (!deps.isOrcaMcpHydrated(sessionId) && createOpts) {
          const co = deps.buildCreateOptsWithStderr({
            ...(createOpts as CreateOpts),
            id: sessionId,
          });
          const shouldHydrateOrcaMcp = await deps.synthesizeOrcaVendorOptionsFromDb(sessionId, co);
          if (shouldHydrateOrcaMcp) {
            if (sess.isTurnRunning()) {
              // 仍交给下方统一 running guard 抛 SESSION_RUNNING，避免重复分支。
              deps.log.warn('send: active Orca session needs MCP rehydrate but turn is running', {
                sessionId,
              });
            } else {
              const rehydrated = await rehydrateActiveOrcaSession(sessionId, co);
              if (rehydrated.kind === 'failure') return rehydrated.result;
              sess = rehydrated.session;
            }
          }
        }
      }

      const openSession = async (resumeRetiredRuntime = false): Promise<ResolveSessionResult> => {
        if (!createOpts)
          throwIpcError('NOT_FOUND', `Session ${sessionId} not found and no createOpts provided`);
        // 顺序不可反:先按 DB 行校正执行字段(引擎 / resume / 凭证 / effort),最后再走
        // 目录对账(model)。DB 行里的模型可能是过期的 —— 平台换认证模式或网关下架后,
        // 历史行不会被自动清理,而目录才是「这个模型还能不能用」的事实源。反过来的话,
        // 目录校正出的可用模型会被 `co.model = row.model` 覆盖回过期值,表现为 chip 显示
        // 一个模型、实际发另一个,且用户看到的是个"能用的"模型名(2026-09-11 实报:Codex
        // 会话 chip 显示 deepseek-v4-flash-vision-exp、实发 claude-opus-5 → 网关
        // `No available channel` 503)。
        const seeded = { ...(createOpts as CreateOpts), id: sessionId };
        try {
          await deps.reconcileCreateOptsWithDb?.(sessionId, seeded);
        } catch (error) {
          if (!(error instanceof CodexMessageForkPreparationError)) throw error;
          return {
            kind: 'failure',
            result: toCompatibleMakerSendResult(createHostSendFailure('LAZY_CREATE_FAILED', error.message)),
          };
        }
        const co = deps.buildCreateOptsWithStderr(seeded);
        phases.mark('liveChecks');
        if (resumeRetiredRuntime) {
          if (co.agentKind !== 'codex') {
            throw new SessionRuntimeRetiredError('The session engine changed during recovery');
          }
          co.requireNativeResume = true;
        }
        return lazyCreateSession(sessionId, co);
      };
      if (!sess) {
        const lazy = await openSession(resumeRetiredRuntime);
        if (lazy.kind === 'failure') return lazy.result;
        sess = lazy.session;
        phases.mark('lazyCreate');
      }
      phases.mark('liveChecks');

      if (sess.isTurnRunning()) {
        throwIpcError('SESSION_RUNNING', `Session ${sessionId} is already running a turn`);
      }
      const requestedSendOpts = (sendOpts ?? {}) as MakerSendOptions;
      if (
        requestedSendOpts.ackInterruptedTurnOnDispatch !== undefined &&
        typeof requestedSendOpts.ackInterruptedTurnOnDispatch !== 'boolean'
      ) {
        throwIpcError('INVALID_PARAMS', 'ackInterruptedTurnOnDispatch must be a boolean');
      }
      let outgoingMessage = message;
      let outgoingSendOpts = sendOpts;
      let cleanupAfterAcceptance: (() => void) | undefined;
      let cleanupBeforeAcceptance: (() => void | Promise<void>) | undefined;
      let cleanupLocalMaterialization: (() => void | Promise<void>) | undefined;
      // `Session.send()` may invoke onAccepted (and therefore persist the
      // durable user row) before a later abort/stop makes it return
      // `accepted:false`.  Keep local materialisation alive once that row
      // exists; otherwise the pre-accept cleanup would delete the only media
      // reference still used by the transcript.
      let userMessagePersisted = false;
      let sendAccepted = false;
      if (deps.materializeDirectSendOssAttachments) {
        const materialized = await deps.materializeDirectSendOssAttachments(
          sessionId,
          outgoingMessage,
          outgoingSendOpts,
        );
        outgoingMessage = materialized.message;
        // A materializer that has no sendOpts rewrite may omit the field. Keep
        // the caller's persistence/dispatch options in that case; dropping
        // them would silently turn a durable user send into a non-persisted
        // direct vendor call.
        if (materialized.sendOpts !== undefined) outgoingSendOpts = materialized.sendOpts;
        cleanupAfterAcceptance = materialized.cleanupAfterAcceptance;
        cleanupBeforeAcceptance = materialized.cleanupBeforeAcceptance;
        cleanupLocalMaterialization = materialized.cleanupLocalMaterialization;
      }
      const cleanupRejectedMaterialization = async (): Promise<void> => {
        if (userMessagePersisted) {
          // The local file is now owned by the durable transcript row. The
          // remote OSS object is still ephemeral and can be released even if
          // the vendor later rejects or throws after onAccepted.
          try {
            cleanupAfterAcceptance?.();
          } catch (err) {
            deps.log.warn('send: direct OSS post-persist cleanup failed', {
              sessionId,
              err: err instanceof Error ? err.message : String(err),
            });
          }
          return;
        }
        if (!cleanupBeforeAcceptance) return;
        try {
          await cleanupBeforeAcceptance();
        } catch (err) {
          deps.log.warn('send: direct OSS materialization cleanup failed', {
            sessionId,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      };
      const cleanupAcceptedNonPersistedMaterialization = async (): Promise<void> => {
        // Without a durable transcript row, no later lifecycle callback owns the
        // local media refs. Accepted direct sends must release them here; a
        // persisted send intentionally keeps them for transcript replay.
        if (userMessagePersisted || !cleanupLocalMaterialization) return;
        try {
          await cleanupLocalMaterialization();
        } catch (err) {
          // Vendor dispatch is already irreversible; cleanup remains best effort.
          deps.log.warn('send: accepted direct OSS local cleanup failed', {
            sessionId,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      };
      let normalized: IpcUserMessage;
      try {
        normalized = await deps.prepareSendUserMessage(sessionId, outgoingMessage);
      } catch (err) {
        await cleanupRejectedMaterialization();
        throw err;
      }
      // session-agent-switch:切换后的首条消息把交接前缀拼进 wire payload。
      // 落库/显示内容(persistUserMessage.content)不含交接段——display 与 sent 分离。
      const pendingHandoff = (await deps.peekPendingHandoff?.(sessionId)) ?? null;
      phases.mark('prepareMessage');
      const withHandoff = pendingHandoff
        ? prependHandoffToUserMessage(normalized as HandoffWireMessage, pendingHandoff)
        : normalized;
      // 计划对账:旧的未收口计划让 agent 顺手交代(更新/修订/清掉)。位置在交接段
      // 之前——两段各自带"以下是用户的新消息"式结束标记,对账在外层不破坏交接正文。
      // 只对"用户真的开口"的普通新轮次注入,判定用白名单而非枚举内部来源
      // (scheduler/auto-resume/compact/UI 触发续跑…漏一个就会让自动轮次去动
      // 一份用户没打算收的计划):
      //  - 排除一切带内部来源标记的派发(origin / autoResume);
      //  - 排除斜杠控制消息(/compact 等,以 '/' 开头的纯指令)与合成触发
      //    ([UI_ACTION_TRIGGER] 前缀,coordinator 的续跑指令);
      //  - 只在消息即将作为可显示 user 行落库(persistUserMessage.content 非空)
      //    时注入——内部控制轮次都不落可显示 user 行。
      // 失败静默跳过:对账是锦上添花,不能挡发送。
      const soForReconcile = (outgoingSendOpts ?? {}) as MakerSendOptions;
      // 落库内容是 stringifyUserContent 信封({"text":...}),裸 startsWith 只会
      // 看到 '{'——必须先抽出纯文本再分类,否则 /compact、[UI_ACTION_TRIGGER]
      // 一类控制消息全部漏网(review P2)。
      const reconcilePersistContent = soForReconcile.persistUserMessage?.content;
      const reconcilePersistText =
        reconcilePersistContent !== undefined
          ? extractPlainText(reconcilePersistContent).trim()
          : '';
      // 仅附件轮次(图片/文件,text 为空)同样是"用户真的开口":信封里带
      // images/files 即认可显示 user 行,不要求正文非空(review P2)。
      const reconcileHasAttachments = (() => {
        if (typeof reconcilePersistContent !== 'string') return false;
        if (!reconcilePersistContent.startsWith('{')) return false;
        try {
          const parsed = JSON.parse(reconcilePersistContent) as {
            images?: unknown;
            files?: unknown;
          };
          return (
            (Array.isArray(parsed.images) && parsed.images.length > 0) ||
            (Array.isArray(parsed.files) && parsed.files.length > 0)
          );
        } catch {
          return false;
        }
      })();
      // 斜杠开头不等于控制指令:`/tmp/build.log 为什么失败` 是普通提问,按首字符
      // 排除会让它绕过对账、遗留计划失去这一轮的收口机会(review P2)。信封里的
      // slashCommandRanges 是权威判据 —— Composer 对新消息总会写这个键(空数组
      // 表示"确认没有指令",见 stringifyUserContent 的注释),所以键在时只认
      // 起点为 0 的真实指令范围;键不在(旧数据 / 非 Composer 生产者)才退回
      // 首字符启发式。
      const reconcileSlashRanges = (() => {
        if (typeof reconcilePersistContent !== 'string') return undefined;
        if (!reconcilePersistContent.startsWith('{')) return undefined;
        try {
          const parsed = JSON.parse(reconcilePersistContent) as { slashCommandRanges?: unknown };
          return Array.isArray(parsed.slashCommandRanges) ? parsed.slashCommandRanges : undefined;
        } catch {
          return undefined;
        }
      })();
      const startsWithSlashCommand =
        reconcileSlashRanges !== undefined
          ? reconcileSlashRanges.some(
              (range) => (range as { start?: unknown } | null)?.start === 0,
            )
          : reconcilePersistText.startsWith('/');
      const isOrdinaryUserTurn =
        soForReconcile.origin === undefined &&
        soForReconcile.persistUserMessage?.autoResume !== true &&
        soForReconcile.persistUserMessage?.origin === undefined &&
        soForReconcile.persistUserMessage?.delivery !== 'steer' &&
        (reconcilePersistText.length > 0 || reconcileHasAttachments) &&
        !startsWithSlashCommand &&
        !reconcilePersistText.startsWith('[UI_ACTION_TRIGGER]');
      // 计划对账、目标状态、会话元信息、授权历史四次读互不依赖,一起发出,不在发送
      // 路径上逐个排队等本地库。
      const planReconcileRead = isOrdinaryUserTurn
        ? deps.peekPlanReconcileNote?.(sessionId).catch(() => null)
        : undefined;
      const goalInactiveRead =
        (isOrdinaryUserTurn || soForReconcile.origin?.kind === 'scheduler') &&
        shouldPrependMobileClientPromptNote(normalized, sess.agentKind)
          ? deps.peekGoalInactiveNote?.(sessionId).catch(() => null)
          : undefined;
      const metaRead = deps.getSessionMeta(sessionId).catch(() => null);
      const autoReviewHistoryRead =
        isOrdinaryUserTurn && typeof soForReconcile[AUTO_REVIEW_SOURCE_CONTENT] === 'string'
          ? deps.readAutoReviewHistory(sessionId).catch((): AutoReviewHistoryMessage[] => {
              deps.log.warn('auto-review user history unavailable', { sessionId });
              return [];
            })
          : undefined;
      const planReconcile = (await planReconcileRead) ?? null;
      const withPlanReconcile = planReconcile
        ? prependNoteToWireUserMessage(withHandoff as HandoffWireMessage, planReconcile.note)
        : withHandoff;
      // 目标状态说明:用户的普通新轮次与自动任务轮次都要带上,模型才不会照着历史继续
      // 吐裁决块、承诺自动续跑。原生命令必须留在消息开头,同手机说明的占位规则。
      const goalInactiveNote = (await goalInactiveRead) ?? null;
      const withGoalInactiveNote = goalInactiveNote
        ? prependNoteToWireUserMessage(withPlanReconcile as HandoffWireMessage, goalInactiveNote)
        : withPlanReconcile;
      const so = (outgoingSendOpts ?? {}) as MakerSendOptions;
      // 手机客户端说明:同样只进 wire payload,落库/显示内容(persistUserMessage.content)
      // 不含它。位置在交接段**之前** —— 交接正文自带「以下是用户的新消息」结束标记,
      // 排在它后面会让说明插到那句话之后(顺序推导同 agentHandoff.composeForkOriginHandoff:
      // 元信息在前、交接正文在后、由交接自带的标记统一收尾)。
      // 两个来源:直连 maker:send 走 async context(deps 注入);排队 / 插入路径走
      // coordinator 从队列项透传的 so.fromMobileClient(drain 时 context 已结束)。
      const mobileClientNote =
        (deps.isMobileClientInvoke?.() === true || so.fromMobileClient === true)
        && shouldPrependMobileClientPromptNote(normalized, sess.agentKind)
          ? buildMobileClientPromptNote()
          : null;
      const withMobileNote = mobileClientNote
        ? prependNoteToWireUserMessage(withGoalInactiveNote as HandoffWireMessage, mobileClientNote)
        : withGoalInactiveNote;
      // 界面语言说明:与手机说明同层、同占位规则(原生命令必须留在消息开头)。跟随
      // 发起端(本机 / mobile / scheduler 排队)声明的界面语言,取不到落回 main 语言。
      const uiLanguageNote = shouldPrependMobileClientPromptNote(normalized, sess.agentKind)
        ? buildUiLanguageErrorNote(turnUiLanguageFromSendOpts(so, getResolvedMainLocale()))
        : null;
      const withUiLanguageNote = uiLanguageNote
        ? prependNoteToWireUserMessage(withMobileNote as HandoffWireMessage, uiLanguageNote)
        : withMobileNote;
      // MCP App 卡片经 ui/update-model-context 留下的最新上下文:只进 wire,不进历史;
      // 派发前复核卡片仍有效,被接受后才消费,失败留给下一次发送。
      const appContext = shouldPrependMobileClientPromptNote(normalized, sess.agentKind)
        ? await mcpAppModelContext(sessionId)
        : undefined;
      const outgoing = appContext?.text
        ? prependNoteToWireUserMessage(withUiLanguageNote as HandoffWireMessage, appContext.text)
        : withUiLanguageNote;
      const meta = await metaRead;
      let persistUserMessage = readPersistUserMessageOption(so);
      // coordinator 派发时从落库正文取出的用户原文；只有它能证明是用户本人此刻写下的。
      const trustedUserText = typeof so[AUTO_REVIEW_SOURCE_CONTENT] === 'string'
        ? so[AUTO_REVIEW_SOURCE_CONTENT] as string
        : undefined;
      // 普通用户 turn 从本地历史恢复授权：会话重建 / 冷启动后引擎没有累积意图，
      // 此前的限制与撤回必须跟着恢复，助手交接与装饰文本不算用户同意。
      let restoredAutoReviewIntent: AutoReviewUserIntent | undefined;
      if (isOrdinaryUserTurn && trustedUserText !== undefined) {
        const history = (await autoReviewHistoryRead) ?? [];
        restoredAutoReviewIntent = restoreAutoReviewUserIntent(history, {
          clientId: persistUserMessage?.clientId ?? '',
          content: persistUserMessage?.content ?? { text: trustedUserText },
          authoredText: trustedUserText,
        });
      }
      phases.mark('historyReads');
      // 定时跟进(scheduler 排队派发):prompt 是 Host / agent 写的,不是用户新给的授权。
      // 在全部准备之后、vendor 派发之前按原任务的用户历史恢复授权(含之后的撤回),并
      // 核验排队时的权限 / 计划模式没被改过、live 权限稳定且与库一致;不一致就不派发。
      const scheduledContinuation = so.origin?.kind === 'scheduler';
      const queuedModes = createOpts as { permissionMode?: unknown; planMode?: unknown } | undefined;
      let latestScheduledModes: { permissionMode: string; planModeEnabled: boolean } | null = null;
      const assertScheduledModes = (): void => {
        const live = sess?.stablePermissionModeState;
        if (
          !latestScheduledModes ||
          deps.getSession(sessionId) !== sess ||
          !live ||
          live.mode !== latestScheduledModes.permissionMode ||
          latestScheduledModes.permissionMode !== queuedModes?.permissionMode ||
          latestScheduledModes.planModeEnabled !== queuedModes?.planMode
        ) {
          throwIpcError('PRECONDITION_FAILED', SCHEDULED_MODES_CHANGED_MESSAGE);
        }
      };
      const resolveScheduledIntent = scheduledContinuation
        ? async (): Promise<AutoReviewUserIntent> => {
            let history: AutoReviewHistoryMessage[] = [];
            try {
              history = await deps.readAutoReviewHistory(sessionId);
            } catch {
              deps.log.warn('auto-review continuation history unavailable', { sessionId });
            }
            latestScheduledModes = await deps.readScheduledPermissions(sessionId);
            assertScheduledModes();
            return restoreAutoReviewUserIntent(history);
          }
        : undefined;
      const topLevelClearBoundary = normalizeExpectedClearBoundary(so.expectedClearBoundaryMs);
      const topLevelInputGeneration = normalizeExpectedInputGeneration(so.expectedInputGeneration);
      if (
        persistUserMessage &&
        ((persistUserMessage.expectedClearBoundaryMs === undefined &&
          topLevelClearBoundary !== undefined) ||
          (persistUserMessage.expectedInputGeneration === undefined &&
            topLevelInputGeneration !== undefined))
      ) {
        persistUserMessage = {
          ...persistUserMessage,
          ...(persistUserMessage.expectedClearBoundaryMs === undefined &&
          topLevelClearBoundary !== undefined
            ? { expectedClearBoundaryMs: topLevelClearBoundary }
            : {}),
          ...(persistUserMessage.expectedInputGeneration === undefined &&
          topLevelInputGeneration !== undefined
            ? { expectedInputGeneration: topLevelInputGeneration }
            : {}),
        };
      }
      const finalFenceOverrides: Record<string, unknown> = {};
      if (
        topLevelClearBoundary === undefined &&
        persistUserMessage?.expectedClearBoundaryMs !== undefined
      ) {
        finalFenceOverrides.expectedClearBoundaryMs = persistUserMessage.expectedClearBoundaryMs;
      }
      if (
        topLevelInputGeneration === undefined &&
        persistUserMessage?.expectedInputGeneration !== undefined
      ) {
        finalFenceOverrides.expectedInputGeneration = persistUserMessage.expectedInputGeneration;
      }
      const finalFenceSendOpts =
        Object.keys(finalFenceOverrides).length > 0 &&
        outgoingSendOpts &&
        typeof outgoingSendOpts === 'object'
          ? { ...(outgoingSendOpts as Record<string, unknown>), ...finalFenceOverrides }
          : Object.keys(finalFenceOverrides).length > 0
            ? finalFenceOverrides
            : outgoingSendOpts;
      let staleUserMessageRewound = false;
      const rewindPersistedUserMessageAfterClearIfStale = async (): Promise<void> => {
        const persistedUserMessage = persistUserMessage;
        const expectedClearBoundaryMs = persistedUserMessage?.expectedClearBoundaryMs;
        if (
          !persistedUserMessage ||
          !userMessagePersisted ||
          staleUserMessageRewound ||
          expectedClearBoundaryMs === undefined ||
          !deps.isClearBoundaryCurrent ||
          deps.isClearBoundaryCurrent(
            sessionId,
            expectedClearBoundaryMs,
            persistedUserMessage.expectedInputGeneration,
          )
        ) {
          return;
        }
        staleUserMessageRewound = true;
        try {
          await deps.rewindPersistedUserMessageAfterClear?.(
            sessionId,
            persistedUserMessage.clientId,
          );
        } catch (err) {
          // The send is already stale; cleanup remains best-effort and must not
          // turn a clear race into a duplicate retry prompt.
          deps.log.warn('send: stale user row rewind after clear failed', {
            sessionId,
            clientId: persistedUserMessage.clientId,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      };
      const directPreDispatchHook = persistUserMessage ? null : deps.beforeDispatchDirectUserTurn;
      let directPreDispatchHookStarted = false;
      let userPromptPreviewSessionId: string | null = null;
      let userPromptPreviewClientId: string | null = null;
      try {
        if (directPreDispatchHook) {
          await directPreDispatchHook(sessionId);
          directPreDispatchHookStarted = true;
          phases.mark('beforeDispatchHooks');
        }
        // Capture on the executor immediately before vendor code. sess.send may
        // synchronously publish the continuation's new started marker before it
        // resolves, so the old-turn ack must use this strictly earlier value.
        // Every accepted send acks the old interrupted marker, not only Continue.
        const interruptedAckAt = Math.max(0, Date.now() - 1);
        const dispatch = (session: MakerSendTransactionSession) => session.send(outgoing as never, {
          ...(so[AUTO_REVIEW_SOURCE_CONTENT] !== undefined
            ? { [AUTO_REVIEW_SOURCE_CONTENT]: so[AUTO_REVIEW_SOURCE_CONTENT] }
            : {}),
          ...(restoredAutoReviewIntent !== undefined
            ? { [AUTO_REVIEW_USER_INTENT]: restoredAutoReviewIntent }
            : {}),
          ...(resolveScheduledIntent ? { resolveAutoReviewUserIntent: resolveScheduledIntent } : {}),
          ...(appContext?.text ? { beforeProviderStart: () => appContext.assertCurrent() } : {}),
          logTitle: meta?.title,
          messageUuid: so.messageUuid,
          userName: so.userName,
          throwOnStartFailure: so.throwOnStartFailure,
          turnAttemptToken: so.turnAttemptToken,
          signal: so.signal,
          // scheduler 排队消息:origin 打到本轮 turnOrigin(IM 转播识别自动 turn),
          // 与 runner 直发路径的 session.send({ origin }) 语义对齐。
          ...(so.origin ? { origin: so.origin } : {}),
          // 本条消息的计划意图快照(点击发送/入队瞬间的勾选,排队行透传)。对已
          // 存活会话是权威——排队期间用户改勾选不影响已排队行,反向也不误消耗
          // (语义见 maker-core SendOptions.planMode;undefined = 旧的消耗武装态)。
          ...(typeof (createOpts as { planMode?: unknown } | undefined)?.planMode === 'boolean'
            ? { planMode: (createOpts as { planMode: boolean }).planMode }
            : {}),
          ...(session.agentKind === 'pi' &&
          persistUserMessage &&
          containsManagedAttachment(persistUserMessage.content) &&
          deps.linkPiUserEntry
            ? {
                onTranscriptUserEntry: async (piEntryId: string) => {
                  try {
                    const linked = await deps.linkPiUserEntry?.(
                      sessionId,
                      persistUserMessage.clientId,
                      piEntryId,
                    );
                    if (linked === false) {
                      deps.log.warn('send: Pi transcript entry target row missing', {
                        sessionId,
                        clientId: persistUserMessage.clientId,
                        piEntryId,
                      });
                    }
                  } catch (err) {
                    // provider 已接受 prompt；关联补丁失败只能降级为 legacy 恢复，不能
                    // 把发送结果翻成 rejected，避免 UI 重发同一条消息。
                    deps.log.warn('send: Pi transcript entry link failed (non-fatal)', {
                      sessionId,
                      clientId: persistUserMessage.clientId,
                      piEntryId,
                      err: err instanceof Error ? err.message : String(err),
                    });
                  }
                },
              }
            : {}),
          onAccepted: persistUserMessage
            ? async () => {
                if (userMessagePersisted) return;
                phases.mark('sessionReserve');
                persistUserMessage.onPersisting?.();
                deps.previewUserPrompt?.(session, persistUserMessage.content, {
                  source: 'maker_send:onPersisting',
                  clientId: persistUserMessage.clientId,
                });
                userPromptPreviewSessionId = sessionId;
                userPromptPreviewClientId = persistUserMessage.clientId;
                try {
                  await deps.createDbMessage(
                    sessionId,
                    {
                      clientId: persistUserMessage.clientId,
                      role: 'user',
                      content: persistUserMessage.content,
                      agentMeta: {
                        uuid: so.messageUuid,
                        ...(scheduledContinuation
                          ? { autoReviewUserText: SCHEDULED_CONTINUATION_RECEIPT }
                          : trustedUserText !== undefined ? { autoReviewUserText: trustedUserText } : {}),
                        sdkSessionId: persistUserMessage.sdkSessionId,
                        ...(persistUserMessage.delivery
                          ? { delivery: persistUserMessage.delivery }
                          : {}),
                        // 自动补发的续跑指令:renderer 隐藏气泡 + 渲染「已重新连接」活动行,
                        // 同时也是 host 跳过额度充值的判据(见 register 的 createDbMessage)。
                        ...(persistUserMessage.autoResume ? { autoResume: true } : {}),
                        ...(persistUserMessage.autoResumeInfo
                          ? { autoResumeInfo: persistUserMessage.autoResumeInfo }
                          : {}),
                        ...(persistUserMessage.autoResumeKind
                          ? { autoResumeKind: persistUserMessage.autoResumeKind }
                          : {}),
                        ...(persistUserMessage.recoveryCheckpoint
                          ? { recoveryCheckpoint: persistUserMessage.recoveryCheckpoint }
                          : {}),
                        ...(persistUserMessage.origin ? { origin: persistUserMessage.origin } : {}),
                        // scheduler 排队消息:与 runner 直发路径落库的 agentMeta.origin
                        // 对齐,renderer 据此渲染"由自动化任务发送"标签。
                        ...(so.origin ? { origin: so.origin } : {}),
                      },
                    },
                    persistUserMessage.shouldBroadcast ||
                      persistUserMessage.expectedClearBoundaryMs !== undefined
                      ? {
                          ...(persistUserMessage.shouldBroadcast
                            ? { shouldBroadcast: persistUserMessage.shouldBroadcast }
                            : {}),
                          ...(persistUserMessage.expectedClearBoundaryMs !== undefined
                            ? {
                                expectedClearBoundaryMs: persistUserMessage.expectedClearBoundaryMs,
                              }
                            : {}),
                        }
                      : undefined,
                  );
                } catch (err) {
                  persistUserMessage.onPersistFailed?.();
                  throw err;
                }
                userMessagePersisted = true;
                phases.mark('persistUserMessage');
                await rewindPersistedUserMessageAfterClearIfStale();
                // onPersisted 里可能挂着排队 orca 消息的 accepted 副作用(置 running /
                // autoBridgePending), 必须 await 完再放行 turn(同直发路径语义)。
                await persistUserMessage.onPersisted?.();
                phases.mark('beforeDispatchHooks');
              }
            : undefined,
          onDispatching: () => {
            phases.mark(persistUserMessage ? 'vendorStart' : 'sessionReserve');
            phases.report(deps.log, sessionId);
            if (resolveScheduledIntent) assertScheduledModes();
            if (persistUserMessage?.shouldBroadcast && !persistUserMessage.shouldBroadcast()) {
              throwIpcError(
                'PRECONDITION_FAILED',
                'REMOTE_OPTIMISTIC_INPUT_SUPERSEDED: input preparation was superseded',
              );
            }
            deps.assertBeforeVendorDispatch?.(sessionId, finalFenceSendOpts);
            if (persistUserMessage?.clientId) {
              deps.onModelDispatched?.(sessionId, persistUserMessage.clientId);
            }
            if (userPromptPreviewSessionId) {
              deps.dispatchUserPromptPreview?.(
                userPromptPreviewSessionId,
                userPromptPreviewClientId ?? undefined,
              );
            }
          },
        });
        let sendResult: SessionSendResult;
        try {
          sendResult = await dispatch(sess);
        } catch (error) {
          if (!(error instanceof SessionRuntimeRetiredError) || !createOpts || so.signal?.aborted) {
            throw error;
          }
          if (deps.getSession(sessionId) === sess) {
            await deps.withRehydrateCloseSuppressed(sessionId, () => deps.closeSession(sessionId));
          }
          if (so.signal?.aborted) throw error;
          deps.assertBeforeVendorDispatch?.(sessionId, finalFenceSendOpts);
          const recovered = await openSession(true);
          if (recovered.kind === 'failure') {
            await rewindPersistedUserMessageAfterClearIfStale();
            await cleanupRejectedMaterialization();
            if (userPromptPreviewSessionId && userPromptPreviewClientId) {
              deps.rollbackUserPromptPreview?.(
                userPromptPreviewSessionId,
                userPromptPreviewClientId,
                'maker_send:failed-before-dispatch',
              );
            }
            if (directPreDispatchHookStarted) deps.onUndispatchedDirectUserTurn?.(sessionId);
            return recovered.result;
          }
          sess = recovered.session;
          sendResult = await dispatch(sess);
        }
        sendAccepted = sendResult.accepted;
        if (sendAccepted) {
          appContext?.consume();
          cleanupAfterAcceptance?.();
          await cleanupAcceptedNonPersistedMaterialization();
        } else {
          await rewindPersistedUserMessageAfterClearIfStale();
          await cleanupRejectedMaterialization();
        }
        // Ordinary input (queued, direct, or remote) also replaces the previous
        // interruption. onAccepted alone is insufficient: dispatch can still be
        // cancelled before the vendor actually starts.
        if (sendResult.accepted) {
          try {
            await deps.ackInterruptedTurnDispatched?.(sessionId, interruptedAckAt);
          } catch (err) {
            // Dispatch is irreversible; marker persistence remains best-effort
            // and cannot turn an accepted send into a renderer-visible failure.
            deps.log.warn('send: interrupted-turn dispatch ack failed', {
              sessionId,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        }
        if (pendingHandoff && sendResult.accepted) {
          // 只有跨过不可逆 dispatch 边界才消费;未派发保留 pending 下次重试。
          deps.consumePendingHandoff?.(sessionId);
        }
        if (planReconcile?.sealedTurnId && sendResult.accepted) {
          try {
            await deps.consumeSealedPlanReconcileNote?.(sessionId, planReconcile.sealedTurnId);
          } catch (err) {
            deps.log.warn('send: completed plan guard consume failed', {
              sessionId,
              turnId: planReconcile.sealedTurnId,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        }
        if (userPromptPreviewSessionId && userPromptPreviewClientId) {
          if (sendResult.accepted) {
            deps.commitUserPromptPreview?.(userPromptPreviewSessionId, userPromptPreviewClientId);
          } else {
            deps.rollbackUserPromptPreview?.(
              userPromptPreviewSessionId,
              userPromptPreviewClientId,
              'maker_send:not-dispatched',
            );
          }
        }
        if (directPreDispatchHookStarted && !sendResult.accepted) {
          deps.onUndispatchedDirectUserTurn?.(sessionId);
        }
        return toCompatibleMakerSendResult(
          toDesktopSessionDispatchOutcome(sendResult, {
            source: 'maker-ipc',
            context: `SEND/${sessionId}/send`,
          }),
        );
      } catch (err) {
        if (!sendAccepted) {
          await rewindPersistedUserMessageAfterClearIfStale();
          await cleanupRejectedMaterialization();
        }
        if (userPromptPreviewSessionId && userPromptPreviewClientId) {
          deps.rollbackUserPromptPreview?.(
            userPromptPreviewSessionId,
            userPromptPreviewClientId,
            'maker_send:failed-before-dispatch',
          );
        }
        if (directPreDispatchHookStarted) {
          deps.onUndispatchedDirectUserTurn?.(sessionId);
        }
        if (deps.isSessionRunningError(err)) {
          throwIpcError('SESSION_RUNNING', `Session ${sessionId} is already running a turn`);
        }
        throw err;
      }
    },
  };
}
