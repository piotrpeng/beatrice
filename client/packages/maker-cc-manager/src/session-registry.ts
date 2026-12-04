/**
 * SessionRegistry — manages per-session SDK Query lifecycle inside the manager.
 *
 * Phase 2 scope (MVP):
 *   - One Query per session
 *   - Async loop consumes Query → calls onEvent for each SDKMessage
 *   - inputQueue per session — query/send pushes into it, SDK streamInput consumes
 *   - Control methods (setModel/interrupt/etc.) forward to the live Query
 *   - Single attached client per session — newer attach replaces older
 *
 * Phase 5 will add: ring buffer + disk log for detach/reattach replay.
 *
 * SDK Query factory is injected so tests can pass a mock without touching the
 * real @anthropic-ai/claude-agent-sdk. Production binary wires the real SDK.
 */
// Modified by the Kwork project.

import type {
  ContextUsageSnapshot,
  QueryContextUsageNotification,
  QueryEventNotification,
  QueryToolGuard,
  SubagentModelAccessResult,
  SessionClosedNotification,
  SessionListEntry,
  SessionQuotaStopParams,
  ClientReplacedNotification,
} from './protocol.js';
import {
  AWB_QUOTA_STOP_FIELD,
  KWORK_HELPER_SESSION_ENV,
  KWORK_HELPER_SOCK_ENV,
  FILE_PREIMAGE_EVENT,
  isMemoryBundleInvocation,
  isProxyBundleInvocation,
  OPAQUE_WRITE_EVENT,
  readClaudeInputUuid,
} from './protocol.js';
import { randomUUID } from 'node:crypto';
import { open, stat } from 'node:fs/promises';
import { isAbsolute, join as joinPath, resolve as resolvePath } from 'node:path';

import { isReadOnlyBashCommand } from '@cindy/maker-shared/read-only-bash';

import { createAsyncQueue, type AsyncQueue } from './async-queue.js';
import { rebaseForkOntoAnchor, type ForkResumeOptions } from './fork-anchor.js';
import {
  appendUsageLedger,
  FLUSH_INTERVAL_MS,
  SessionUsageMeter,
  type UsageLedgerRow,
} from './usage-meter.js';

/* ============================== SDK-shaped types ============================== */

/**
 * Minimal subset of @anthropic-ai/claude-agent-sdk Query interface that the
 * manager actually uses. Declared locally to keep this file SDK-version-agnostic
 * (manager binary pins SDK in package.json; this interface evolves with it).
 */
export interface SdkQueryLike extends AsyncIterable<unknown> {
  interrupt(): Promise<void>;
  /**
   * Optional — terminate the underlying CLI subprocess (SDK >= 0.2.x).
   * Used as kill escalation when interrupt + input end do not make the
   * consume loop exit: closing the transport ends/errors the async
   * iterator, so the loop genuinely finishes.
   */
  close?(): void;
  setModel(model?: string): Promise<void>;
  setPermissionMode(mode: string): Promise<void>;
  applyFlagSettings(settings: Record<string, unknown>): Promise<void>;
  getContextUsage?(): Promise<unknown>;
  /**
   * Authoritative MCP registry after settings/plugin discovery. The init event
   * only carries names, so it cannot distinguish a harness plugin from a
   * user/project/local MCP that normalizes to the same tool prefix.
   */
  mcpServerStatus?(): Promise<Array<{
    name: string;
    status: string;
    scope?: string;
  }>>;
  /** Optional — stop a single background task (SDK >= 0.2.x). */
  stopTask?(taskId: string): Promise<void>;
  /**
   * Optional — Claude SDK file rewind. Missing on old SDK / RemoteQuery MVP.
   * dryRun:true 只问会动哪些文件; false 立刻把工作区退回 userUuid 那一轮。
   */
  rewindFiles?(
    userUuid: string,
    opts?: { dryRun?: boolean },
  ): Promise<{
    canRewind: boolean;
    error?: string;
    filesChanged?: string[];
    insertions?: number;
    deletions?: number;
  }>;
  // streamInput(stream: AsyncIterable<...>) is implicit — we pass our queue
  // via options.prompt at construction time, not via post-construction call.
}

/**
 * canUseTool callback shape — mirrors SDK's CanUseTool but simplified for
 * wire transport. The daemon-side callback forwards this to the attached
 * client via reverse-request RPC.
 */
export type CanUseToolCallback = (
  toolName: string,
  input: Record<string, unknown>,
  options: {
    toolUseID: string;
    title?: string;
    displayName?: string;
    description?: string;
    suggestions?: unknown[];
    blockedPath?: string;
    decisionReason?: string;
    agentID?: string;
  },
) => Promise<{
  behavior: 'allow' | 'deny';
  updatedInput?: Record<string, unknown>;
  updatedPermissions?: unknown[];
  message?: string;
}>;

type SdkHookCallback = (input: unknown) => Promise<unknown>;

export type SdkHooks = Record<
  string,
  Array<{
    matcher?: string;
    hooks: SdkHookCallback[];
  }>
>;

export interface SdkQueryFactoryOptions {
  /** SDK options.prompt — push-based AsyncIterable of user messages. */
  inputStream: AsyncIterable<unknown>;
  /** Working directory for the cc subprocess. */
  cwd: string;
  /** Model id to start with. */
  model: string;
  /** Env dict forwarded to cc subprocess (auth, base url, etc.). */
  env: Record<string, string>;
  /** MCP server configs (stdio/sse/http only — in-process rejected before this layer). */
  mcpServers?: Record<string, unknown>;
  /** Defaults to acceptEdits in MVP — host explicitly passes if different. */
  permissionMode?: string;
  /** Verbatim passthrough; we don't introspect. */
  systemPrompt?: unknown;
  /** Verbatim passthrough. */
  additionalDirectories?: string[];
  /** Verbatim passthrough. */
  allowedTools?: string[];
  /** Verbatim passthrough. */
  disallowedTools?: string[];
  /** Verbatim passthrough (preset shape). */
  tools?: unknown;
  /** Resume an SDK session by uuid (Phase 5 reattach). */
  resume?: string;
  /** Extra SDK options; daemon-owned hooks are merged after this object. */
  extraOptions?: Record<string, unknown>;
  /**
   * Daemon-owned in-process hooks. Unlike callbacks inside extraOptions, these
   * are created after the RPC boundary and are never serialized.
   */
  hooks?: SdkHooks;
  /**
   * canUseTool callback — when SDK needs permission, this is called.
   * If not provided, SDK uses its own permissionMode logic (acceptEdits default).
   */
  canUseTool?: CanUseToolCallback;
  /**
   * SDK oauth_token_refresh callback — remote cc hit 401 on its subscription
   * OAuth token; forwarded to the attached desktop via reverse-request RPC.
   * Only wired when the session env carries CLAUDE_CODE_OAUTH_TOKEN (the SDK
   * auto-injects CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH=1 when the callback exists,
   * so wiring it for gateway-key sessions would misroute API-key 401s).
   */
  getOAuthToken?: () => Promise<string | null>;
}

/**
 * Factory returns an SDK Query-shaped object. Production wires the real SDK;
 * tests wire a fake that emits scripted events.
 */
export type SdkQueryFactory = (opts: SdkQueryFactoryOptions) => SdkQueryLike;

/* ============================== Session state ============================== */

export interface CreateSessionOptions {
  sessionId: string;
  awbSessionId?: string;
  cwd: string;
  model: string;
  env: Record<string, string>;
  mcpServers?: Record<string, unknown>;
  permissionMode?: string;
  /** ChatInput 档位,含 SDK 没有的 ask。未传时 Ask 与 Auto 无法区分,ask-mode 工具 fail-closed 走回连。 */
  hostPermissionMode?: string;
  interactive?: boolean;
  systemPrompt?: unknown;
  additionalDirectories?: string[];
  allowedTools?: string[];
  disallowedTools?: string[];
  mcpSkipApprovalTools?: string[];
  mcpAskModeTools?: string[];
  tools?: unknown;
  toolGuards?: QueryToolGuard[];
  /** 写文件工具执行前就地取 preimage,作为合成事件回传桌面(见 protocol v5)。 */
  captureFileChanges?: boolean;
  resumeSdkSessionId?: string;
  extraOptions?: Record<string, unknown>;
}

/**
 * Per-session ring buffer entry. Mirrors QueryEventNotification fields so
 * replay just sends them out verbatim.
 */
interface BufferedEvent {
  seq: number;
  ts: string;
  message: unknown;
  executionPlanMode: boolean | null;
  /** message 的 JSON 字节数(UTF-8),用于重放缓冲的字节上限。 */
  bytes: number;
}

interface SessionState {
  sessionId: string;
  cwd: string;
  model: string;
  inputQueue: AsyncQueue<unknown>;
  query: SdkQueryLike;
  /** Seq counter — monotonic per session. */
  nextSeq: number;
  /** Latest seq we've emitted (`nextSeq - 1` after first event). */
  lastSeq: number;
  /** ISO when session was created. */
  startedAt: string;
  /** ISO of last observed SDK event (null until first event). */
  lastEventAt: string | null;
  /**
   * Epoch ms of last user send or SDK event. Used by idle reaper / LRU cap.
   * Distinct from lastEventAt (ISO string for wire list) so reaping is cheap.
   */
  lastActivityAtMs: number;
  /** SDK's internal session uuid, captured from first SDKSystemMessage (init). */
  sdkSessionId: string | null;
  /** Whether the consume loop is still running. */
  alive: boolean;
  /** Text from accepted user inputs in the current turn, used by tool guards. */
  toolGuardSelectionText: string;
  /** False after an SDK result; the next accepted input starts a fresh turn. */
  toolGuardTurnActive: boolean;
  /**
   * SDK 正在出一轮(见过 assistant / stream_event、还没见到 result)。和
   * toolGuardTurnActive 的区别:后台任务结束后 CLI 自己续起的一轮不经过 sendMessage,
   * 只有这里看得见。
   */
  sdkTurnLive: boolean;
  /** 额度叫停后等着这一轮的 result,到了就把它改成额度错误收尾(见 quotaStop)。 */
  quotaStop: Omit<SessionQuotaStopParams, 'sessionId'> | null;
  /** Connected host/user/project/local MCPs that may own a colliding prefix. */
  toolGuardMcpServerNames: ReadonlySet<string>;
  /** Host-injected MCPs are non-harness sources even before SDK init. */
  toolGuardHostMcpServerNames: ReadonlySet<string>;
  /** Last confirmed SDK mode from init/status or a successful control request. */
  permissionMode: string | null;
  /** ChatInput 档位;未传则为 null,ask-mode 工具不短路。 */
  hostPermissionMode: string | null;
  /** daemon canUseTool 在 reverse-RPC 之前直接 allow 的工具。 */
  mcpSkipApprovalTools: ReadonlySet<string>;
  /** 仅 Ask / Plan 才回连的工具;其它档位与 skip 名单同款短路。 */
  mcpAskModeTools: ReadonlySet<string>;
  /**
   * forceful kill 已开始 (interrupt 发出、inputQueue 已/将 end) 但 consume
   * loop 尚未退出 — 此窗口内 alive 仍为 true, sendMessage 必须显式拒绝
   * (Greptile P1: ended queue 的 push 静默丢, 其他连接 attach+send 会让
   * 用户消息看似成功实则消失)。
   */
  killing?: boolean;
  /** consume loop 的完成 promise — kill 同步等待它 (带看门狗)。 */
  consumeLoopDone?: Promise<void>;
  /** Currently attached client's notify function; null when no client is attached. */
  attachedNotify: AttachedNotify | null;
  /**
   * Last structured context snapshot, if any. Auto-collection after init/result
   * was removed: that SDK control request shares Claude stdin with query/send.
   * `/context` still calls getContextUsage on demand and does not write here.
   */
  contextUsage: ContextUsageSnapshot | null;
  /**
   * In-memory ring buffer of recent events for detach/reattach replay.
   * When over capacity, oldest entries are dropped (replay can't go back
   * to seq=1 anymore — UI should warn or refresh).
   */
  buffer: BufferedEvent[];
  lastAcceptedInputUuid: string | null;
  /** Retain the latest turn boundary even if later background output evicts it. */
  lastTurnResult: BufferedEvent | null;
  /** Max events buffered before dropping oldest. */
  bufferCapacity: number;
  /** 重放缓冲的总字节数(按 message 的 JSON 字节累计)。 */
  bufferBytes: number;
  /** 重放缓冲的字节上限;超了同样从最旧的开始丢。 */
  bufferByteLimit: number;
  /**
   * 正在向哪个客户端重放缓冲。这期间该客户端的实时事件照旧进 buffer,但不再
   * 直接 notify —— 由重放循环按 seq 顺序补发,避免旧事件和新事件在 socket 上
   * 交错。存 notify 而不是 bool:重放途中换了客户端时,新客户端要照常收实时事件。
   */
  replayingNotify: AttachedNotify | null;
  /** AWB 托管 daemon 才有:按调用记账(见 usage-meter.ts)。 */
  usageMeter: SessionUsageMeter | null;
  /** 还在跑的后台任务 id(按 SDK task_* 系统消息维护,见 trackBackgroundTask)。 */
  backgroundTasks: Set<string>;
}

/**
 * Notify callback installed via `registry.attach()`. Single union signature so
 * TypeScript can dispatch the three variants without complaining about
 * overload mismatches. Callers narrow on `kind` to read `n` safely.
 */
export type AttachedNotify = (
  kind: 'event' | 'contextUsage' | 'closed' | 'replaced',
  n:
    | QueryEventNotification
    | QueryContextUsageNotification
    | SessionClosedNotification
    | ClientReplacedNotification,
) => void | Promise<void>;

const TASK_DONE_STATUSES = new Set(['completed', 'failed', 'killed', 'stopped']);

/**
 * 一条 SDK 事件 message 的 JSON 字节数(UTF-8),用于重放缓冲的字节上限。
 *
 * 只计 message、不含通知外壳(sessionId/seq/ts),两者量级一致,做上限够用。
 * 序列化失败(不该发生,SDK 事件都是 JSON)时按 0 记,不让记账本身把事件
 * 循环打断。
 */
function jsonByteLength(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
  } catch {
    return 0;
  }
}

/**
 * 按 SDK 的 task_* 系统消息维护「还在跑的后台任务」。task_started 记上,
 * task_notification(终态)或 task_updated 改成终态时去掉。
 */
export function trackBackgroundTask(tasks: Set<string>, message: unknown): void {
  const m = message as { type?: unknown; subtype?: unknown; task_id?: unknown; patch?: { status?: unknown } } | null;
  if (!m || m.type !== 'system' || typeof m.task_id !== 'string' || !m.task_id) return;
  if (m.subtype === 'task_started') tasks.add(m.task_id);
  else if (m.subtype === 'task_notification') tasks.delete(m.task_id);
  else if (m.subtype === 'task_updated' && typeof m.patch?.status === 'string') {
    if (TASK_DONE_STATUSES.has(m.patch.status)) tasks.delete(m.task_id);
  }
}

/* ============================== Registry ============================== */

/**
 * Callback that the session registry invokes when SDK's canUseTool fires for
 * a session. The implementation should forward this as a reverse-request to
 * the attached client and return the client's decision.
 */
export type ApprovalRequestForwarder = (
  sessionId: string,
  params: import('./protocol.js').ApprovalRequestParams,
  options?: { timeoutMs: number },
) => Promise<import('./protocol.js').ApprovalRequestResult>;

/**
 * Callback that the session registry invokes when SDK's getOAuthToken fires
 * for a session (subscription token expired mid-turn). The implementation
 * should forward this as a reverse-request to the attached client and return
 * the fresh token (or null when refresh failed / client too old).
 */
export type OAuthRefreshForwarder = (
  sessionId: string,
  params: import('./protocol.js').OAuthRefreshParams,
) => Promise<import('./protocol.js').OAuthRefreshResult>;

/**
 * Callback that the session registry invokes when a remote session's
 * Agent/Task PreToolUse resolves an explicit subagent model — daemon asks the
 * attached desktop whether the current account/route allows it. Missing
 * implementation, no attached client, or an old desktop replying
 * UNKNOWN_METHOD must all degrade to `{ status: 'unknown' }` (fail-open) —
 * this is a preflight, not a security boundary the daemon can enforce alone.
 */
export type SubagentModelAccessForwarder = (
  sessionId: string,
  params: import('./protocol.js').SubagentModelAccessParams,
) => Promise<import('./protocol.js').SubagentModelAccessResult>;

export interface SessionRegistryOptions {
  sdkQueryFactory: SdkQueryFactory;
  /**
   * Max events buffered per session for replay on reattach.
   * See DEFAULT_BUFFER_CAPACITY for how the value is chosen.
   * Phase 5 keeps this in-memory only; later PR adds disk log so reconnect
   * across manager restart works.
   */
  bufferCapacity?: number;
  /**
   * 重放缓冲的字节上限(按每条事件 message 的 JSON 字节累计,默认 64 MiB)。
   * 和 bufferCapacity 一起生效,先到哪个先用哪个丢最旧的。
   */
  bufferByteLimit?: number;
  /**
   * Watchdog for kill(): how long to wait for the consume loop to exit
   * after interrupt + input end before escalating to query.close().
   * Default 10_000. Tests override with small values.
   */
  killSettleWatchdogMs?: number;
  /**
   * Grace period after the close() escalation to still let the consume
   * loop exit before kill() fails with SESSION_KILL_TIMEOUT. Default 5_000.
   */
  killCloseGraceMs?: number;
  /**
   * Called when a session's SDK canUseTool fires and a client is attached.
   * Implementation should send a reverse-request RPC to the client. If not
   * provided (or if no client is attached), the registry defaults to 'deny'.
   */
  onApprovalRequest?: ApprovalRequestForwarder;
  /**
   * Called when a session's SDK getOAuthToken fires (401 on the subscription
   * token). Implementation should send a reverse-request RPC to the client
   * (SSH) or hit the Node loopback refresher (AWB-hosted).
   * If not provided, sessions get no refresh callback (pre-refresh behavior).
   */
  onOAuthRefresh?: OAuthRefreshForwarder;
  /**
   * Agent/Task 执行前向当前 desktop 查询实时账号模型准入(见
   * {@link SubagentModelAccessForwarder})。未提供、没接上桌面、或桌面异常都
   * 必须降级 unknown,不能因为这个可选预检把整个工具调用挂死。
   */
  onSubagentModelAccessRequest?: SubagentModelAccessForwarder;
  /**
   * AWB-hosted daemons refresh against the Node loopback and do not need a
   * desktop client attached. SSH/remote still requires an attached client.
   */
  allowDetachedOAuthRefresh?: boolean;
  /**
   * 本 daemon 的 unix socket 绝对路径。只用于给 kwork_issue 的 stdio MCP
   * 注入回连坐标 —— 只有 daemon 同时知道 socket 路径和 sessionId, desktop 两
   * 者都不知道 (AWB 的 socket 在 operator 的 state 目录下, 由 Server 决定)。
   */
  ccMgrSocketPath?: string;
  /**
   * AWB 托管 daemon 的记账文件路径(operator state 目录下)。给了就按调用记账、
   * 追加写这里,Server 节点定时导入;SSH 远端的 daemon 不给,不留没人读的文件。
   */
  usageLedgerPath?: string;
  logger?: {
    debug(msg: string, ctx?: Record<string, unknown>): void;
    info(msg: string, ctx?: Record<string, unknown>): void;
    warn(msg: string, ctx?: Record<string, unknown>): void;
    error(msg: string, ctx?: Record<string, unknown>): void;
  };
}

/**
 * 重放缓冲容量。它和"多久发现断线"是绑死的:断开期间产生的事件超出容量,
 * 重连时 replayLossy,续传就接不上了。
 *
 * 跨洋 WebSocket 桥判死放宽到 ~60s、重连退避最长 ~75s 之后,最坏一次断开
 * 能到两分多钟,1000 条不够兜。
 *
 * 条数之外再加字节上限:4000 条大事件(带 tool_result / base64 图片)能到几百
 * MiB,只按条数限挡不住内存。逐事件记 JSON 字节数(重放时本来也要 stringify),
 * 超了字节上限就和超条数一样从最旧的丢。没有这个上限时的老注释里说的
 * 「按字节量开销压在事件循环上」,现在接受这点成本换内存上限。
 */
const DEFAULT_BUFFER_CAPACITY = 4000;
/** 重放缓冲字节上限:4000 条之外的兜底,总量封在 64 MiB。 */
const DEFAULT_BUFFER_BYTE_LIMIT = 64 * 1024 * 1024;
const DEFAULT_KILL_SETTLE_WATCHDOG_MS = 10_000;
const DEFAULT_KILL_CLOSE_GRACE_MS = 5_000;

export class SessionRegistry {
  private readonly sessions = new Map<string, SessionState>();
  private readonly factory: SdkQueryFactory;
  private readonly logger: NonNullable<SessionRegistryOptions['logger']>;
  private readonly bufferCapacity: number;
  private readonly bufferByteLimit: number;
  private readonly onApprovalRequest?: ApprovalRequestForwarder;
  private readonly onOAuthRefresh?: OAuthRefreshForwarder;
  private readonly onSubagentModelAccessRequest?: SubagentModelAccessForwarder;
  private readonly allowDetachedOAuthRefresh: boolean;
  private readonly ccMgrSocketPath?: string;
  private readonly usageLedgerPath?: string;
  private readonly killSettleWatchdogMs: number;
  private readonly killCloseGraceMs: number;

  constructor(opts: SessionRegistryOptions) {
    this.factory = opts.sdkQueryFactory;
    this.bufferCapacity = opts.bufferCapacity ?? DEFAULT_BUFFER_CAPACITY;
    this.bufferByteLimit = opts.bufferByteLimit ?? DEFAULT_BUFFER_BYTE_LIMIT;
    this.onApprovalRequest = opts.onApprovalRequest;
    this.onOAuthRefresh = opts.onOAuthRefresh;
    this.onSubagentModelAccessRequest = opts.onSubagentModelAccessRequest;
    this.allowDetachedOAuthRefresh = opts.allowDetachedOAuthRefresh === true;
    this.ccMgrSocketPath = opts.ccMgrSocketPath;
    this.usageLedgerPath = opts.usageLedgerPath;
    this.killSettleWatchdogMs = opts.killSettleWatchdogMs ?? DEFAULT_KILL_SETTLE_WATCHDOG_MS;
    this.killCloseGraceMs = opts.killCloseGraceMs ?? DEFAULT_KILL_CLOSE_GRACE_MS;
    this.logger =
      opts.logger ?? {
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      };
    if (this.usageLedgerPath) {
      setInterval(() => this.flushUsage(), FLUSH_INTERVAL_MS).unref();
    }
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /**
   * 给回连型 bundle(调用形状是 `node KWORK_PROXY_BUNDLE_PATH --server <x>`
   * 的 stdio 配置,见 {@link isProxyBundleInvocation})补上回连坐标
   * (socket + sessionId)。
   *
   * 判定按调用**形状**,不按 server 名字是否命中一份写死的名单 —— 内置的
   * kwork_issue / kwork_browser 等 8 个能力和用户自定义的本机 MCP
   * 走的是同一个判定,新增能力不需要 daemon 跟着改代码。
   *
   * 为什么由 daemon 补而不是 desktop 直接写:socket 路径是 daemon 自己启动时
   * 拿到的 (AWB 下它在 operator 的 state 目录, 由 Server 决定路径), desktop
   * 无从得知;sessionId 虽然 desktop 知道, 但和 socket 一起注入才能保证两个
   * 值同源。其余 MCP server 原样透传。
   */
  private withHelperCallbackEnv(
    sessionId: string,
    mcpServers: Record<string, unknown> | undefined,
  ): Record<string, unknown> | undefined {
    if (!mcpServers) return mcpServers;
    const present = Object.keys(mcpServers).filter((name) =>
      isProxyBundleInvocation(mcpServers[name]),
    );
    // 记忆 bundle 只拿坐标去回连 session_search, 拿不到也照常保留。
    const memory = Object.keys(mcpServers).filter((name) =>
      isMemoryBundleInvocation(mcpServers[name]),
    );
    if (present.length === 0 && memory.length === 0) return mcpServers;
    const callbackEnv = this.buildCallbackEnv(sessionId);
    if (!callbackEnv) {
      // 没有 socket 路径就注入不了回连坐标 —— bundle 起来也只会返回
      // HOST_NOT_READY。留着它徒增一个必失败的工具, 不如整个摘掉。
      const rest = { ...mcpServers };
      for (const name of present) {
        this.logger.warn(`${name} dropped — no cc-mgr socket path configured`, { sessionId });
        delete rest[name];
      }
      return rest;
    }
    const next = { ...mcpServers };
    for (const name of [...present, ...memory]) {
      const cfg = next[name] as { env?: Record<string, string> };
      next[name] = {
        ...cfg,
        env: { ...callbackEnv, ...(cfg.env ?? {}), ...pickCallbackCoordinates(callbackEnv) },
      };
    }
    return next;
  }

  /**
   * 回连型 bundle 子进程需要的完整 env;没有 socket 路径时返回 null。
   *
   * 两个消费方共用这一份:Claude 走 withHelperCallbackEnv 直接注进 stdio 配置;
   * codex 的 agent 不跑在本 daemon 上, 由桌面经 callback/attach 取回同一份 env
   * 写进 ThreadStartParams.config。别在任何一侧另抄一份 —— 回连坐标漂了的失败
   * 方式是 bundle 静默 exit(1), 会话里只留一个工具面恒为空的 server。
   */
  buildCallbackEnv(sessionId: string): Record<string, string> | null {
    if (!this.ccMgrSocketPath) return null;
    // 一旦给 stdio server 显式指定 env, MCP 传输层就不保证再继承 daemon 的
    // 环境 —— 而 command 是裸 `node`, 少了 PATH 直接 spawn 不到。把子进程真正
    // 需要的几项显式带上, 不整份透传 process.env(节点上有网关密钥等不该进
    // 这个纯转发子进程的东西)。
    const env: Record<string, string> = {};
    for (const key of ['PATH', 'HOME', 'LANG', 'NODE_OPTIONS']) {
      const value = process.env[key];
      if (typeof value === 'string' && value !== '') env[key] = value;
    }
    env[KWORK_HELPER_SOCK_ENV] = this.ccMgrSocketPath;
    env[KWORK_HELPER_SESSION_ENV] = sessionId;
    return env;
  }

  create(opts: CreateSessionOptions): SessionState {
    const existing = this.sessions.get(opts.sessionId);
    if (existing?.alive) {
      throw makeRegistryError('SESSION_ALREADY_EXISTS', `session ${opts.sessionId} already exists`);
    }
    if (existing) {
      // existing dead session(same sessionId 复用): 直接 delete 让新 query/start
      // 接管。**MVP**:dead session 未读 events(断开期间产出)当前**不恢复**;SDK 已把
      // 它们写进 jsonl,future 走 read-since-lineNo recovery 从磁盘读回(follow-up,
      // 尚未实现)。删掉这个内存 entry 是安全的,不影响未来的 jsonl recovery。
      this.sessions.delete(opts.sessionId);
    }
    const inputQueue = createAsyncQueue<unknown>();

    // sessionRef is captured by the canUseTool closure (called later, after session is assigned).
    let sessionRef: SessionState | null = null;
    const appendToolGuardSelectionText = (text: string | undefined): void => {
      if (!sessionRef || !text) return;
      sessionRef.toolGuardSelectionText = [sessionRef.toolGuardSelectionText, text]
        .filter(Boolean)
        .join('\n');
    };

    // Build canUseTool callback that routes approval requests to attached client via RPC.
    const canUseTool: CanUseToolCallback | undefined = this.onApprovalRequest
      ? async (toolName, input, options) => {
          const deniedGuard = findDeniedToolGuard(
            opts.toolGuards,
            toolName,
            sessionRef?.toolGuardSelectionText ?? '',
            sessionRef?.toolGuardMcpServerNames ?? EMPTY_MCP_SERVER_NAMES,
          );
          if (deniedGuard) {
            this.logger.warn('tool denied by host routing guard in canUseTool', {
              sessionId: opts.sessionId,
              toolName,
              toolNamePrefix: deniedGuard.toolNamePrefix,
              invocation: deniedGuard.invocation,
            });
            return {
              behavior: 'deny',
              message:
                deniedGuard.denialMessage ??
                'This downstream tool source was not selected.',
            };
          }
          if (shouldSkipMcpApproval(sessionRef, toolName)) {
            return { behavior: 'allow', updatedInput: input };
          }
          if (!sessionRef?.attachedNotify) {
            this.logger.warn('canUseTool fired without attached client — denying', {
              sessionId: opts.sessionId,
              toolName,
            });
            return { behavior: 'deny', message: 'no client attached for approval' };
          }
          try {
            // The desktop restores its exact underlying SDK mode while this reverse
            // request is pending. Do not overwrite that confirmed mode on allow.
            if (toolName === 'ExitPlanMode' && sessionRef) {
              sessionRef.permissionMode = null;
              this.publishPermissionMode(sessionRef);
            }
            const result = await this.onApprovalRequest!(opts.sessionId, {
              sessionId: opts.sessionId,
              requestId: options.toolUseID,
              kind: toolName === 'AskUserQuestion' ? 'ask_user_question'
                : toolName === 'ExitPlanMode' ? 'plan_review'
                : 'permission',
              toolName,
              input,
              title: options.title,
              displayName: options.displayName,
              description: options.description,
              suggestions: options.suggestions,
              metadata: {
                ...(options.blockedPath ? { blockedPath: options.blockedPath } : {}),
                ...(options.decisionReason ? { decisionReason: options.decisionReason } : {}),
                ...(options.agentID ? { agentID: options.agentID } : {}),
                // The daemon has authoritative scoped MCP provenance. This
                // attestation tells the desktop not to repeat the route check
                // from the provenance-less init payload.
                capabilityRoutingChecked: true,
              },
            }, ...(opts.interactive && (toolName === 'AskUserQuestion' || toolName === 'ExitPlanMode')
              ? [{ timeoutMs: 0 }] as const
              : [] as const));
            if (result.kind === 'ask_user_question') {
              return {
                behavior: 'allow',
                updatedInput: { ...input, answers: result.answers ?? {} },
              };
            }
            if (result.kind === 'plan_review') {
              const originalPlan = typeof (input as Record<string, unknown>).plan === 'string'
                ? (input as Record<string, unknown>).plan as string
                : '';
              if (result.behavior === 'deny') {
                if (!result.dismissed) appendToolGuardSelectionText(result.reason);
                return { behavior: 'deny', message: result.reason ?? 'plan rejected by user' };
              }
              appendToolGuardSelectionText(
                toolGuardSelectionAddedByPlanEdit(
                  opts.toolGuards,
                  originalPlan,
                  result.editedPlan,
                ),
              );
              const finalPlan = result.editedPlan ?? originalPlan;
              return { behavior: 'allow', updatedInput: { ...input, plan: finalPlan } };
            }
            // permission kind
            if (result.behavior === 'allow') {
              return {
                behavior: 'allow',
                updatedInput: result.updatedInput ?? input,
                updatedPermissions: result.permissionUpdates,
              };
            }
            return { behavior: 'deny', message: result.reason ?? 'denied by user' };
          } catch (err) {
            this.logger.warn('onApprovalRequest threw — denying', {
              sessionId: opts.sessionId,
              toolName,
              error: (err as Error).message,
            });
            return { behavior: 'deny', message: 'approval request failed' };
          }
        }
      : undefined;

    // Wire the SDK's oauth refresh callback only for sessions whose env carries
    // a subscription OAuth token — the SDK injects CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH=1
    // whenever the callback exists, and gateway-key sessions must not have their
    // API-key 401s misrouted into a subscription refresh (mirrors the local
    // maker-core wiring in claude-code/index.ts).
    const getOAuthToken: (() => Promise<string | null>) | undefined =
      this.onOAuthRefresh && opts.env.CLAUDE_CODE_OAUTH_TOKEN
        ? async () => {
            if (!sessionRef?.attachedNotify && !this.allowDetachedOAuthRefresh) {
              this.logger.warn('getOAuthToken fired without attached client — returning null', {
                sessionId: opts.sessionId,
              });
              return null;
            }
            try {
              const stale = opts.env.CLAUDE_CODE_OAUTH_TOKEN;
              const result = await this.onOAuthRefresh!(opts.sessionId, {
                sessionId: opts.sessionId,
                staleToken: stale,
              });
              if (result.token) {
                opts.env.CLAUDE_CODE_OAUTH_TOKEN = result.token;
                if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
                  process.env.CLAUDE_CODE_OAUTH_TOKEN = result.token;
                }
              }
              return result.token ?? null;
            } catch (err) {
              // Old desktop (UNKNOWN_METHOD) / RPC timeout / refresh failure all land
              // here — null lets the SDK surface the auth error (pre-refresh behavior).
              this.logger.warn('onOAuthRefresh failed — returning null', {
                sessionId: opts.sessionId,
                error: (err as Error).message,
              });
              return null;
            }
          }
        : undefined;

    const resolveSubagentModelAccess = this.onSubagentModelAccessRequest
      ? async (toolName: string, toolInput: unknown): Promise<SubagentModelAccessResult & { model?: string }> => {
          const model = effectiveSubagentModel(
            opts.env.CLAUDE_CODE_SUBAGENT_MODEL,
            toolName,
            toolInput,
          );
          if (!model) return { status: 'unknown' };
          try {
            const result = await this.onSubagentModelAccessRequest!(opts.sessionId, {
              sessionId: opts.sessionId,
              model,
            });
            return { ...result, model };
          } catch (err) {
            // 老桌面(UNKNOWN_METHOD)/ 没接上 / RPC 超时都落这里 —— 预检降级为
            // unknown(放行),不能因为这个可选检查把 Agent/Task 派发挂死。
            this.logger.warn('subagent model access preflight unavailable — allowing', {
              sessionId: opts.sessionId,
              model,
              error: (err as Error).message,
            });
            return { status: 'unknown', model };
          }
        }
      : undefined;

    const guardHooks = createToolGuardHooks(
      opts.toolGuards,
      resolveSubagentModelAccess,
      () => sessionRef?.toolGuardSelectionText ?? '',
      () => sessionRef?.toolGuardMcpServerNames ?? EMPTY_MCP_SERVER_NAMES,
      (toolName, guard) => {
        this.logger.warn('tool denied by host routing guard', {
          sessionId: opts.sessionId,
          toolName,
          toolNamePrefix: guard.toolNamePrefix,
          invocation: guard.invocation,
        });
      },
    );

    const hooks = mergeSdkHooks(
      guardHooks,
      opts.captureFileChanges
        ? createFileCaptureHooks(opts.cwd, (message) => {
            if (sessionRef) this.recordEvent(sessionRef, message);
          })
        : undefined,
    );

    const mcpServers = this.withHelperCallbackEnv(opts.sessionId, opts.mcpServers);
    const { resume, extraOptions } = this.rebaseForkResume(opts);

    const sdkOpts: SdkQueryFactoryOptions = {
      inputStream: inputQueue,
      cwd: opts.cwd,
      model: opts.model,
      env: opts.env,
      ...(mcpServers ? { mcpServers } : {}),
      ...(opts.permissionMode ? { permissionMode: opts.permissionMode } : { permissionMode: 'acceptEdits' }),
      ...(opts.systemPrompt !== undefined ? { systemPrompt: opts.systemPrompt } : {}),
      ...(opts.additionalDirectories ? { additionalDirectories: opts.additionalDirectories } : {}),
      ...(opts.allowedTools ? { allowedTools: opts.allowedTools } : {}),
      ...(opts.disallowedTools ? { disallowedTools: opts.disallowedTools } : {}),
      ...(opts.tools !== undefined ? { tools: opts.tools } : {}),
      ...(resume ? { resume } : {}),
      ...(extraOptions ? { extraOptions } : {}),
      ...(hooks ? { hooks } : {}),
      ...(canUseTool ? { canUseTool } : {}),
      ...(getOAuthToken ? { getOAuthToken } : {}),
    };
    const query = this.factory(sdkOpts);
    const hostMcpServerNames = new Set(Object.keys(opts.mcpServers ?? {}));
    const nowMs = Date.now();
    const session: SessionState = {
      sessionId: opts.sessionId,
      cwd: opts.cwd,
      model: opts.model,
      inputQueue,
      query,
      nextSeq: 1,
      lastSeq: 0,
      startedAt: new Date(nowMs).toISOString(),
      lastEventAt: null,
      lastActivityAtMs: nowMs,
      sdkSessionId: null,
      alive: true,
      toolGuardSelectionText: '',
      toolGuardTurnActive: false,
      sdkTurnLive: false,
      quotaStop: null,
      toolGuardMcpServerNames: hostMcpServerNames,
      toolGuardHostMcpServerNames: hostMcpServerNames,
      permissionMode: null,
      hostPermissionMode: opts.hostPermissionMode ?? null,
      mcpSkipApprovalTools: new Set(opts.mcpSkipApprovalTools ?? []),
      mcpAskModeTools: new Set(opts.mcpAskModeTools ?? []),
      attachedNotify: null,
      contextUsage: null,
      buffer: [],
      lastAcceptedInputUuid: null,
      lastTurnResult: null,
      bufferCapacity: this.bufferCapacity,
      bufferBytes: 0,
      bufferByteLimit: this.bufferByteLimit,
      replayingNotify: null,
      usageMeter: this.usageLedgerPath
        ? new SessionUsageMeter((rows) => this.writeUsage(rows), {
            cumulativeStartsAtZero: !opts.resumeSdkSessionId,
            awbSessionId: opts.awbSessionId,
          })
        : null,
      backgroundTasks: new Set(),
    };
    sessionRef = session;
    this.sessions.set(opts.sessionId, session);
    this.startConsumeLoop(session);
    this.logger.info('session created', { sessionId: opts.sessionId, model: opts.model });
    return session;
  }

  get(sessionId: string): SessionState {
    const s = this.sessions.get(sessionId);
    if (!s) {
      throw makeRegistryError('SESSION_NOT_FOUND', `session ${sessionId} not found`);
    }
    return s;
  }

  list(): SessionListEntry[] {
    const out: SessionListEntry[] = [];
    for (const s of this.sessions.values()) {
      out.push(this.sessionToListEntry(s));
    }
    return out;
  }

  private sessionToListEntry(s: SessionState): SessionListEntry {
    return {
      sessionId: s.sessionId,
      ...(s.sdkSessionId ? { sdkSessionId: s.sdkSessionId } : {}),
      cwd: s.cwd,
      model: s.model,
      lastSeq: s.lastSeq,
      alive: s.alive,
      startedAt: s.startedAt,
      lastEventAt: s.lastEventAt,
      lastActivityAtMs: s.lastActivityAtMs,
      turnActive: s.toolGuardTurnActive,
      killing: s.killing === true,
      backgroundTasks: s.backgroundTasks.size,
    };
  }

  /**
   * Push a user message into the session's SDK input queue.
   */
  sendMessage(sessionId: string, message: unknown): void {
    const s = this.get(sessionId);
    if (!s.alive) {
      throw makeRegistryError('SESSION_NOT_FOUND', `session ${sessionId} is no longer alive`);
    }
    // kill 窗口 (killing=true 且 consume loop 未退出) 必须显式拒绝:
    // inputQueue 已 end, push 静默丢 — 看似发送成功实则消息消失
    // (Greptile P1)。调用方应稍后重试或走 fresh start。
    if (s.killing) {
      throw makeRegistryError(
        'SESSION_KILL_PENDING',
        `session ${sessionId} is being killed (input closed) — retry shortly or start a fresh query`,
      );
    }
    const accepted = s.inputQueue.push(message);
    if (!accepted) {
      throw makeRegistryError(
        'SESSION_NOT_FOUND',
        `session ${sessionId} input is closed`,
      );
    }
    s.lastAcceptedInputUuid = readClaudeInputUuid(message);
    s.lastActivityAtMs = Date.now();
    s.usageMeter?.noteTurnStart();
    const userText = extractUserMessageText(message);
    s.toolGuardSelectionText = s.toolGuardTurnActive
      ? [s.toolGuardSelectionText, userText].filter(Boolean).join('\n')
      : userText;
    s.toolGuardTurnActive = true;
  }

  async setModel(sessionId: string, model: string): Promise<void> {
    const s = this.get(sessionId);
    await s.query.setModel(model);
    s.model = model; // Local mirror — actual SDK takes effect next turn.
  }

  async setPermissionMode(
    sessionId: string,
    mode: string,
    hostPermissionMode?: string,
  ): Promise<void> {
    const s = this.get(sessionId);
    const sdkMode = mode === 'ask' ? 'default' : mode;
    await s.query.setPermissionMode(sdkMode);
    s.permissionMode = sdkMode;
    if (hostPermissionMode) s.hostPermissionMode = hostPermissionMode;
    this.publishPermissionMode(s);
  }

  getExecutionPlanMode(sessionId: string): boolean | null {
    const s = this.get(sessionId);
    return s.alive && !s.killing && s.permissionMode !== null
      ? s.permissionMode === 'plan'
      : null;
  }

  private publishPermissionMode(session: SessionState): void {
    this.publishEvent(session, {
      type: 'system',
      subtype: 'status',
      status: null,
      ...(session.permissionMode !== null ? { permissionMode: session.permissionMode } : {}),
      uuid: randomUUID(),
      session_id: session.sdkSessionId ?? '',
    });
  }

  async applyFlagSettings(sessionId: string, settings: Record<string, unknown>): Promise<void> {
    const s = this.get(sessionId);
    await s.query.applyFlagSettings(settings);
  }

  async getContextUsage(sessionId: string): Promise<unknown> {
    const s = this.get(sessionId);
    if (!s.query.getContextUsage) {
      throw makeRegistryError('SDK_ERROR', 'query.getContextUsage is not supported by this SDK');
    }
    return s.query.getContextUsage();
  }

  async interrupt(sessionId: string): Promise<void> {
    const s = this.get(sessionId);
    await s.query.interrupt();
  }

  /**
   * 账号额度用完:停掉正在跑的一轮和全部后台任务。这一轮的 result 到达时改写成额度
   * 错误收尾(见 recordEvent),桌面据此显示额度提示、到点自动续跑。会话本身保留。
   */
  async quotaStop(
    sessionId: string,
    stop: Omit<SessionQuotaStopParams, 'sessionId'>,
  ): Promise<boolean> {
    const s = this.get(sessionId);
    if (!s.alive || s.killing) return false;
    const turnLive = s.toolGuardTurnActive || s.sdkTurnLive;
    const tasks = [...s.backgroundTasks];
    if (!turnLive && tasks.length === 0) return false;
    if (turnLive) s.quotaStop = stop;
    if (s.query.stopTask) {
      for (const taskId of tasks) {
        try {
          await s.query.stopTask(taskId);
        } catch (err) {
          this.logger.warn('quota stop: stopTask threw', { sessionId, taskId, error: (err as Error).message });
        }
      }
    }
    if (turnLive) await s.query.interrupt();
    return true;
  }

  /** 停止单个后台任务(desktop 用户 Stop 的确定性全停链路,SDK 老版本不支持时报错由客户端降级)。 */
  async stopTask(sessionId: string, taskId: string): Promise<void> {
    const s = this.get(sessionId);
    if (!s.query.stopTask) {
      throw makeRegistryError('SDK_ERROR', 'query.stopTask is not supported by this SDK');
    }
    await s.query.stopTask(taskId);
  }

  async rewindFiles(
    sessionId: string,
    userUuid: string,
    opts?: { dryRun?: boolean },
  ): Promise<{
    canRewind: boolean;
    error?: string;
    filesChanged?: string[];
    insertions?: number;
    deletions?: number;
  }> {
    const s = this.get(sessionId);
    if (!s.alive) {
      throw makeRegistryError('SESSION_NOT_FOUND', `session ${sessionId} is no longer alive`);
    }
    if (!s.query.rewindFiles) {
      throw makeRegistryError('SDK_ERROR', 'query.rewindFiles is not supported by this SDK');
    }
    return s.query.rewindFiles(userUuid, opts);
  }

  /**
   * Close a session: end input queue (lets SDK exit cleanly), mark dead.
   * Idempotent.
   *
   * **关键**: `s.alive = false` 必须在 inputQueue.end() 之前 (或之后立刻) set,
   * **不能等 SDK consume loop 自然退出再设**。否则:
   * 1. client 调 query/close → 这里 return
   * 2. user 立即调 query/send (或新 client attach + send) → openCcManagerSession
   *    看 list 还是 alive=true → 不走 fresh start, 直接 push 进 inputQueue
   * 3. inputQueue 已 end, AsyncQueue.push 静默丢 (没 throw)
   * 4. UI 卡 streaming, 远端永远没新 turn
   * 早设 alive=false 让后续 attach / start 路径正确判 dead。
   */
  async close(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    if (!s.alive) return;
    s.alive = false;
    try {
      await s.query.interrupt();
    } catch (err) {
      this.logger.warn('query interrupt during close threw', {
        sessionId,
        error: (err as Error).message,
      });
    }
    s.inputQueue.end();
  }

  /**
   * Kill (forceful): end input queue + remove from registry without waiting
   * for consume loop to drain. Loop will exit on its own after this.
   */
  async kill(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    if (!s.alive) {
      this.sessions.delete(sessionId);
      return;
    }
    // 先标 killing 再 interrupt:终止窗口从这一刻起对 sendMessage 可见
    // (Greptile P1, 见 SessionState.killing)。
    s.killing = true;
    try {
      await s.query.interrupt();
    } catch (err) {
      this.logger.warn('query interrupt during kill threw', {
        sessionId,
        error: (err as Error).message,
      });
    }
    s.inputQueue.end();
    // 同步等 consume loop 真正退出 (带看门狗):kill 返回时 session
    // 必然不再 alive — client 不再需要用「固定期限轮询 list」猜终止状态
    // (Greptile R27 confidence:固定期限的客户端等待没有 daemon 侧保证,
    // 慢退出场景反复失败)。
    if (s.consumeLoopDone) {
      const settled = await raceWithTimeout(s.consumeLoopDone, this.killSettleWatchdogMs);
      if (!settled) {
        // 升级: 真实 SDK Query 的 close() 直接终止 CLI 子进程 — transport
        // 关闭后 async iterator 必然结束/报错, consume loop 随之为
        // alive=false (由 loop 自己置)。只在 loop 无视 interrupt 的
        // 卡死场景才会走到这里。
        if (typeof s.query.close === 'function') {
          this.logger.warn('consume loop ignored interrupt during kill — escalating to query.close()', {
            sessionId,
            watchdogMs: this.killSettleWatchdogMs,
          });
          try {
            s.query.close();
          } catch (err) {
            this.logger.warn('query.close during kill escalation threw', {
              sessionId,
              error: (err as Error).message,
            });
          }
          const settledAfterClose = await raceWithTimeout(s.consumeLoopDone, this.killCloseGraceMs);
          if (settledAfterClose) return;
        }
        // close() 不可用或 loop 仍不退出 = daemon 病态。绝不把 session
        // 谎报为已退出让恢复路径继续 (Greptile confidence 3/5:同 ID 的
        // 新旧 query 会在远端重叠执行)。抛 SESSION_KILL_TIMEOUT 并保留
        // session (alive 仍 true、killing 保持) — 重试 kill 幂等重进
        // 本流程;恢复手段是重启 cc-mgr daemon。
        throw makeRegistryError(
          'SESSION_KILL_TIMEOUT',
          `SESSION_KILL_TIMEOUT: session ${sessionId} consume loop did not exit after kill ` +
            `(watchdog ${this.killSettleWatchdogMs}ms` +
            `${typeof s.query.close === 'function' ? ` + close grace ${this.killCloseGraceMs}ms` : ''}) — ` +
            `restart the cc-mgr daemon to recover; refusing to report it as exited ` +
            `while the old loop may still be running`,
        );
      }
    }
  }

  /**
   * Attach a client's notify callback to receive event notifications.
   * If another client is already attached, replace it (notify old that
   * it has been replaced).
   *
   * Returns the session's current lastSeq so the client can request
   * replay-from-X if it had been receiving events before disconnect.
   *
   * 重放是异步的:notify 在 socket 写不进去时会返回一个等 drain 的 promise,
   * 这里逐条 await,慢客户端不能把 4000 条事件一口气灌进 daemon 内存。
   * 重放期间实时事件只进 buffer 不直接发,由重放循环按 seq 顺序补发。
   *
   * Phase 5 will add: replay events with seq > sinceSeq from disk log.
   */
  async attach(
    sessionId: string,
    notify: AttachedNotify,
    opts: { sinceSeq?: number; awbSessionId?: string } = {},
  ): Promise<{
    currentSeq: number;
    alive: boolean;
    replayedCount: number;
    replayLossy: boolean;
    lastAcceptedInputUuid: string | null;
    executionPlanMode: boolean | null;
    contextUsage?: ContextUsageSnapshot;
  }> {
    const s = this.get(sessionId);
    if (opts.awbSessionId) s.usageMeter?.bindSession(opts.awbSessionId);
    if (s.attachedNotify && s.attachedNotify !== notify) {
      const replacedNotify = s.attachedNotify;
      // Switch to new client first, then notify the old one (avoid race).
      s.attachedNotify = notify;
      try {
        const replacedMsg: ClientReplacedNotification = {
          sessionId,
          reason: 'another-client-attached',
        };
        replacedNotify('replaced', replacedMsg);
      } catch (err) {
        this.logger.warn('failed to notify replaced client', {
          sessionId,
          error: (err as Error).message,
        });
      }
    } else {
      s.attachedNotify = notify;
    }
    let replayedCount = 0;
    let replayLossy = false;
    if (opts.sinceSeq !== undefined) {
      s.replayingNotify = notify;
      let lastReplayedSeq = opts.sinceSeq;
      try {
        while (s.attachedNotify === notify) {
          const firstBufferedSeq = s.buffer[0]?.seq ?? s.nextSeq;
          const bufferIndex = Math.max(0, lastReplayedSeq - firstBufferedSeq + 1);
          const result = s.lastTurnResult;
          const event = result && result.seq > lastReplayedSeq && result.seq < firstBufferedSeq
            ? result : s.buffer[bufferIndex];
          if (!event) {
            replayLossy ||= lastReplayedSeq < s.lastSeq;
            break;
          }
          replayLossy ||= event.seq > lastReplayedSeq + 1;
          // Recompute the index by seq after every await since the live ring may shift.
          await notify('event', {
            sessionId, seq: event.seq, ts: event.ts, message: event.message,
            executionPlanMode: event.executionPlanMode,
          });
          lastReplayedSeq = event.seq;
          replayedCount += 1;
        }
      } finally {
        if (s.replayingNotify === notify) s.replayingNotify = null;
      }
    }
    return {
      currentSeq: s.lastSeq,
      alive: s.alive,
      replayedCount,
      replayLossy,
      lastAcceptedInputUuid: s.lastAcceptedInputUuid,
      executionPlanMode: this.getExecutionPlanMode(sessionId),
      ...(s.contextUsage ? { contextUsage: s.contextUsage } : {}),
    };
  }

  /**
   * Detach a specific client's notify (if it's the current attached one).
   * Used when a client disconnects gracefully.
   */
  detachIfCurrent(sessionId: string, notify: AttachedNotify): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    if (s.attachedNotify === notify) {
      s.attachedNotify = null;
    }
  }

  /**
   * Detach all sessions that are using the given notify (used when a client
   * connection drops — clear it from every session it might have been on).
   */
  detachAll(notify: AttachedNotify): void {
    for (const s of this.sessions.values()) {
      if (s.attachedNotify === notify) {
        s.attachedNotify = null;
      }
    }
  }

  /**
   * Daemon-wide graceful shutdown — broadcast SESSION_CLOSED with reason='killed'
   * to every still-attached client, then mark all sessions as not-alive.
   *
   * Called from the cc-mgr SIGTERM / SIGINT handler **before** server.stop()
   * closes the socket, so each attached desktop client gets an explicit
   * "session ended" notification it can use to:
   *   1. unblock the in-flight turn's for-await loop (RemoteQuery treats
   *      SESSION_CLOSED as iterator-end)
   *   2. surface a structured error to maker / renderer (vs the silent
   *      "ssh stream just stopped" state, which leaves UI stuck in
   *      isStreaming=true forever — see U2 fallback)
   *
   * Without this, force-upgrade pkill'ing the daemon would silently drop
   * every active turn — UI stays in "thinking..." state until user restarts
   * the desktop. With this, U2's translator can convert SESSION_CLOSED into
   * a proper aborted-turn event, U3 can read those aborts to schedule auto-retry.
   */
  shutdownAll(detail?: string): void {
    this.flushUsage();
    for (const s of this.sessions.values()) {
      // Mark dead BEFORE notify — keeps `alive` flag consistent if notify
      // synchronously throws (we still want the registry to reflect the
      // post-shutdown state).
      const wasAlive = s.alive;
      s.alive = false;
      if (wasAlive) {
        this.notifyClosed(s, 'killed', detail ?? 'daemon shutting down');
      }
    }
  }

  /* ============================== private ============================== */

  /** 分叉锚点落在宿主最近一次压缩之前时改 resume 截好的转录(见 fork-anchor.ts)。失败就原样交给 CLI。 */
  private rebaseForkResume(opts: CreateSessionOptions): ForkResumeOptions {
    const original = { resume: opts.resumeSdkSessionId, extraOptions: opts.extraOptions };
    const configDir = opts.env.CLAUDE_CONFIG_DIR;
    if (!configDir) return original;
    try {
      const rebased = rebaseForkOntoAnchor(joinPath(configDir, 'projects'), opts.cwd, original);
      if (rebased.resume !== original.resume) {
        this.logger.info('fork anchor predates host compaction — resuming sliced transcript', {
          sessionId: opts.sessionId,
          hostSdkSessionId: original.resume,
          forkedSdkSessionId: rebased.resume,
        });
      }
      return rebased;
    } catch (err) {
      this.logger.warn('fork anchor rebase failed — leaving fork to the CLI', {
        sessionId: opts.sessionId,
        error: (err as Error).message,
      });
      return original;
    }
  }

  private startConsumeLoop(session: SessionState): void {
    session.consumeLoopDone = (async (): Promise<void> => {
      try {
        for await (const message of session.query) {
          this.recordEvent(session, message);
          if (isSdkInitMessage(message)) {
            void this.refreshToolGuardMcpServerNames(session);
          }
        }
        // Generator returned normally — session completed.
        session.usageMeter?.flush();
        session.alive = false;
        this.notifyClosed(session, 'completed');
      } catch (err) {
        session.usageMeter?.flush();
        session.alive = false;
        this.logger.warn('session consume loop threw', {
          sessionId: session.sessionId,
          error: (err as Error).message,
        });
        this.notifyClosed(session, 'error', (err as Error).message);
      }
    })();
    // 迟到失败不成 unhandled rejection (kill 的同步等待另有 race 兜底)。
    session.consumeLoopDone.catch(() => undefined);
  }

  private flushUsage(): void {
    for (const s of this.sessions.values()) s.usageMeter?.flush();
  }

  private writeUsage(rows: UsageLedgerRow[]): void {
    if (!this.usageLedgerPath) return;
    try {
      appendUsageLedger(this.usageLedgerPath, rows);
    } catch (err) {
      this.logger.warn('usage ledger append failed', {
        path: this.usageLedgerPath,
        rows: rows.length,
        error: (err as Error).message,
      });
      throw err;
    }
  }

  private recordEvent(session: SessionState, message: unknown): void {
    try {
      session.usageMeter?.observe(message);
    } catch (err) {
      this.logger.warn('usage meter observe threw', {
        sessionId: session.sessionId,
        error: (err as Error).message,
      });
    }
    trackBackgroundTask(session.backgroundTasks, message);
    const type = (message as { type?: unknown } | null)?.type;
    const state = message as { subtype?: unknown; permissionMode?: unknown } | null;
    if (type === 'system' && (state?.subtype === 'init' || state?.subtype === 'status')
      && typeof state.permissionMode === 'string') {
      session.permissionMode = state.permissionMode;
    }
    if (type === 'assistant' || type === 'stream_event') session.sdkTurnLive = true;
    if (isSdkTurnResult(message)) {
      session.sdkTurnLive = false;
      const stop = session.quotaStop;
      if (stop) {
        session.quotaStop = null;
        this.publishEvent(session, quotaStopEnvelope(session.sdkSessionId, stop));
        message = quotaStopResult(message as Record<string, unknown>, stop.message);
      }
    }
    this.publishEvent(session, message);
  }

  private publishEvent(session: SessionState, message: unknown): void {
    const seq = session.nextSeq++;
    session.lastSeq = seq;
    const nowMs = Date.now();
    const ts = new Date(nowMs).toISOString();
    session.lastEventAt = ts;
    session.lastActivityAtMs = nowMs;

    const isInit = isSdkInitMessage(message);
    // Capture SDK's session uuid from the first SDKSystemMessage (init subtype).
    if (!session.sdkSessionId && isInit) {
      session.sdkSessionId = message.session_id;
    }
    const isTurnResult = isSdkTurnResult(message);
    if (isTurnResult) {
      // Keep the text until the next accepted input so any SDK-managed
      // continuation after the result retains the same explicit selection.
      session.toolGuardTurnActive = false;
    }

    // Append to ring buffer for replay. Drop oldest when over capacity (条数或字节).
    const executionPlanMode = this.getExecutionPlanMode(session.sessionId);
    const bytes = jsonByteLength(message);
    const event = { seq, ts, message, executionPlanMode, bytes };
    if (isTurnResult) session.lastTurnResult = bytes <= session.bufferByteLimit ? event : null;
    session.buffer.push(event);
    session.bufferBytes += bytes;
    while (
      session.buffer.length > session.bufferCapacity ||
      session.bufferBytes > session.bufferByteLimit
    ) {
      const dropped = session.buffer.shift();
      if (!dropped) break;
      session.bufferBytes = Math.max(0, session.bufferBytes - dropped.bytes);
    }

    const notification: QueryEventNotification = {
      sessionId: session.sessionId,
      seq,
      ts,
      message,
      executionPlanMode,
    };
    // 重放期间实时事件只进 buffer:重放循环正按 seq 顺序补发,这里再插一条
    // 就会让客户端先看到新事件、后看到旧事件。只对正在重放的客户端生效 ——
    // 重放途中换了客户端,新客户端要照常收实时事件。
    const replayingForAttached =
      session.replayingNotify !== null && session.replayingNotify === session.attachedNotify;
    if (session.attachedNotify && !replayingForAttached) {
      try {
        const pending: unknown = session.attachedNotify('event', notification);
        // notify 在 socket 背压时返回等 drain 的 promise;实时路径不等它,
        // 挂个 catch 防 unhandled rejection(它本身只在断链时落地)。
        if (pending instanceof Promise) {
          void pending.catch((err: Error) => {
            this.logger.warn('attachedNotify event failed', {
              sessionId: session.sessionId,
              seq,
              error: err.message,
            });
          });
        }
      } catch (err) {
        this.logger.warn('attachedNotify event threw', {
          sessionId: session.sessionId,
          seq,
          error: (err as Error).message,
        });
      }
    }
  }

  private async refreshToolGuardMcpServerNames(session: SessionState): Promise<void> {
    const fallbackNames = new Set(session.toolGuardHostMcpServerNames);
    if (!session.query.mcpServerStatus) {
      session.toolGuardMcpServerNames = fallbackNames;
      return;
    }
    try {
      const statuses = await withTimeout(
        session.query.mcpServerStatus(),
        MCP_SERVER_STATUS_TIMEOUT_MS,
        'mcpServerStatus',
      );
      const connectedNonHarnessNames = new Set<string>();
      for (const server of statuses) {
        if (
          server.status === 'connected' &&
          typeof server.name === 'string' &&
          server.name.length > 0 &&
          (
            session.toolGuardHostMcpServerNames.has(server.name) ||
            isUserSettingsMcpScope(server.scope)
          )
        ) {
          connectedNonHarnessNames.add(server.name);
        }
      }
      session.toolGuardMcpServerNames = connectedNonHarnessNames;
      return;
    } catch (error) {
      // Unknown provenance must not disable a host routing guard. Host-injected
      // MCPs remain known non-harness sources; settings MCPs fail closed.
      this.logger.warn('failed to read scoped MCP status for tool guards', {
        sessionId: session.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    session.toolGuardMcpServerNames = fallbackNames;
  }

  private notifyClosed(session: SessionState, reason: SessionClosedNotification['reason'], detail?: string): void {
    if (session.attachedNotify) {
      try {
        const n: SessionClosedNotification = {
          sessionId: session.sessionId,
          reason,
          ...(detail ? { detail } : {}),
        };
        session.attachedNotify('closed', n);
      } catch (err) {
        this.logger.warn('attachedNotify closed threw', {
          sessionId: session.sessionId,
          error: (err as Error).message,
        });
      }
    }
    // GC: keep dead session briefly for session/list diagnostics, then remove
    // to prevent unbounded memory growth in long-running daemon.
    setTimeout(() => {
      const current = this.sessions.get(session.sessionId);
      if (current === session && !current.alive) {
        this.sessions.delete(session.sessionId);
        session.buffer.length = 0;
        session.bufferBytes = 0;
      }
    }, 60_000);
  }
}

interface RegistryError extends Error {
  code:
    | 'SESSION_NOT_FOUND'
    | 'SESSION_ALREADY_EXISTS'
    | 'SESSION_KILL_PENDING'
    | 'SESSION_KILL_TIMEOUT'
    | 'SDK_ERROR';
}

function makeRegistryError(code: RegistryError['code'], message: string): RegistryError {
  const err = new Error(message) as RegistryError;
  err.code = code;
  return err;
}

/** Race a promise against a timeout; resolves true if settled, false on timeout. */
function raceWithTimeout(p: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  return Promise.race([
    p.then(() => true),
    new Promise<false>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    }),
  ]);
}

/** SDK's first SDKSystemMessage variant always has subtype='init' and session_id. */
function isSdkInitMessage(msg: unknown): msg is {
  type: 'system';
  subtype: 'init';
  session_id: string;
  mcp_servers?: Array<{ name?: unknown; status?: unknown }>;
} {
  if (typeof msg !== 'object' || msg === null) return false;
  const m = msg as Record<string, unknown>;
  return m.type === 'system' && m.subtype === 'init' && typeof m.session_id === 'string';
}

/**
 * 额度叫停的错误信封,形状同 SDK 的 API 错误 assistant 消息(`error` tag + 人话正文),
 * translator 按它把这一轮收成 Kwork 额度错误。
 */
function quotaStopEnvelope(
  sdkSessionId: string | null,
  stop: Omit<SessionQuotaStopParams, 'sessionId'>,
): Record<string, unknown> {
  return {
    type: 'assistant',
    uuid: randomUUID(),
    session_id: sdkSessionId ?? '',
    parent_tool_use_id: null,
    // 不用 SDK 的 'rate_limit':那是订阅限流,桌面会走订阅那套恢复提示。
    error: 'awb_quota_exceeded',
    [AWB_QUOTA_STOP_FIELD]: { code: 'QUOTA_EXCEEDED', resetAt: stop.resetAt },
    message: {
      id: `awbquota_${randomUUID()}`,
      type: 'message',
      role: 'assistant',
      model: '<synthetic>',
      content: [{ type: 'text', text: stop.message }],
    },
  };
}

/** 被打断的这一轮 result 一律按出错收尾(SDK 也可能给 success),正文换成额度说明。 */
function quotaStopResult(result: Record<string, unknown>, message: string): Record<string, unknown> {
  return {
    ...result,
    is_error: true,
    subtype: result.subtype === 'success' ? 'error_during_execution' : result.subtype,
    result: message,
  };
}

function isSdkTurnResult(msg: unknown): boolean {
  if (typeof msg !== 'object' || msg === null) return false;
  return (msg as Record<string, unknown>).type === 'result';
}

function extractUserMessageText(message: unknown): string {
  if (typeof message !== 'object' || message === null) return '';
  const envelope = message as Record<string, unknown>;
  if (typeof envelope.text === 'string') return envelope.text;
  if (typeof envelope.message !== 'object' || envelope.message === null) return '';
  const content = (envelope.message as Record<string, unknown>).content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((block) => {
      if (
        typeof block === 'object' &&
        block !== null &&
        (block as Record<string, unknown>).type === 'text' &&
        typeof (block as Record<string, unknown>).text === 'string'
      ) {
        return [(block as Record<string, unknown>).text as string];
      }
      return [];
    })
    .join('\n');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesExplicitSelector(text: string, selector: string): boolean {
  const normalizedSelector = selector.trim();
  if (!normalizedSelector) return false;
  if (normalizedSelector.startsWith('$')) {
    return new RegExp(
      `(^|[^A-Za-z0-9_:-])${escapeRegExp(normalizedSelector)}(?![A-Za-z0-9_:-])`,
      'iu',
    ).test(text);
  }
  if (normalizedSelector.startsWith('/')) {
    return new RegExp(
      `(^|\\s)${escapeRegExp(normalizedSelector)}(?=$|\\s|[.,!?;:，。！？；：])`,
      'iu',
    ).test(text);
  }
  return false;
}

function toolGuardSelectionAddedByPlanEdit(
  toolGuards: readonly QueryToolGuard[] | undefined,
  originalPlan: string,
  editedPlan: string | undefined,
): string {
  if (editedPlan === undefined || editedPlan === originalPlan) return '';
  const added = new Set<string>();
  for (const guard of toolGuards ?? []) {
    if (guard.invocation !== 'explicit-only') continue;
    const selectors = guard.explicitSelectors ?? [];
    for (const selector of selectors) {
      if (
        !matchesExplicitSelector(originalPlan, selector) &&
        matchesExplicitSelector(editedPlan, selector)
      ) {
        added.add(selector.trim());
      }
    }
  }
  return [...added].filter(Boolean).join('\n');
}

const EMPTY_MCP_SERVER_NAMES: ReadonlySet<string> = new Set();

/** init 上的 MCP 状态查询不能堵住事件环;超时就用 host 注入名单。 */
const MCP_SERVER_STATUS_TIMEOUT_MS = 1_000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * 桌面已声明整站可信(或非 Ask 的 host_exec)时,不要再为 canUseTool 付 120s 回连。
 * Ask / Plan 下的 host_exec 仍要弹窗。旧桌面没带 hostPermissionMode 时,ask-mode 工具 fail-closed。
 */
function shouldSkipMcpApproval(session: SessionState | null, toolName: string): boolean {
  if (!session) return false;
  if (session.mcpSkipApprovalTools.has(toolName)) return true;
  if (!session.mcpAskModeTools.has(toolName)) return false;
  if (session.hostPermissionMode === null) return false;
  if (session.hostPermissionMode === 'ask' || session.hostPermissionMode === 'plan') return false;
  if (session.permissionMode === null || session.permissionMode === 'plan') return false;
  return (
    session.hostPermissionMode === 'default' ||
    session.hostPermissionMode === 'acceptEdits' ||
    session.hostPermissionMode === 'auto' ||
    session.hostPermissionMode === 'bypassPermissions'
  );
}

function isUserSettingsMcpScope(scope: unknown): boolean {
  return scope === 'user' || scope === 'project' || scope === 'local';
}

function claudeMcpToolPrefix(serverId: string): string {
  return `mcp__${serverId.replace(/[^a-zA-Z0-9_-]/g, '_')}__`;
}

function hasToolGuardMcpPrefixCollision(
  guard: QueryToolGuard,
  mcpServerNames: ReadonlySet<string>,
): boolean {
  if (guard.invocation === 'root-only') return false;
  if (!guard.sourceServerId) return false;
  // The caller passes only connected host/user/project/local MCPs. An exact id
  // can therefore be a user MCP shadowing the harness source.
  for (const serverId of mcpServerNames) {
    if (claudeMcpToolPrefix(serverId) === guard.toolNamePrefix) return true;
  }
  return false;
}

function findDeniedToolGuard(
  toolGuards: readonly QueryToolGuard[] | undefined,
  toolName: string,
  selectionText: string,
  mcpServerNames: ReadonlySet<string>,
  agentId?: string,
): QueryToolGuard | undefined {
  const guard = toolGuards?.find(
    (candidate) =>
      (candidate.invocation === 'root-only'
        ? toolName === candidate.toolNamePrefix
        : toolName.startsWith(candidate.toolNamePrefix)) &&
      !hasToolGuardMcpPrefixCollision(candidate, mcpServerNames),
  );
  if (!guard || guard.invocation === 'auto') return undefined;
  if (guard.invocation === 'root-only') {
    return typeof agentId === 'string' && agentId.length > 0 ? guard : undefined;
  }
  if (
    guard.invocation === 'explicit-only' &&
    guard.explicitSelectors?.some((selector) =>
      matchesExplicitSelector(selectionText, selector),
    )
  ) {
    return undefined;
  }
  return guard;
}

/**
 * 回连坐标那两项 —— 调用方自带的 env 不得覆盖它们(覆盖了 bundle 就连去别处)。
 * 所以它们在 merge 顺序里排最后。
 */
function pickCallbackCoordinates(env: Record<string, string>): Record<string, string> {
  return {
    [KWORK_HELPER_SOCK_ENV]: env[KWORK_HELPER_SOCK_ENV]!,
    [KWORK_HELPER_SESSION_ENV]: env[KWORK_HELPER_SESSION_ENV]!,
  };
}

/** 上游本地 PreToolUse 钩子认的写文件工具,原样搬过来。 */
const KNOWN_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
/** preimage 单文件上限,与桌面侧 MAX_CAPTURE_FILE_BYTES 对齐。 */
const MAX_PREIMAGE_BYTES = 10 * 1024 * 1024;

function firstToolPath(toolInput: unknown): string | undefined {
  if (!toolInput || typeof toolInput !== 'object') return undefined;
  const input = toolInput as Record<string, unknown>;
  return ['file_path', 'path', 'notebook_path']
    .map((key) => input[key])
    .find((value): value is string => typeof value === 'string' && value.length > 0);
}

/**
 * 读 preimage,上限之外的部分绝不拉进内存。
 *
 * 与桌面端 turn-change-set/store.ts 的 readTextFileForCapture 同款:先 stat,
 * 超过 10 MiB 直接按 tooLarge 返回。stat 和读之间文件还可能变大,所以按
 * MAX_PREIMAGE_BYTES + 1 封顶读 —— 多出来的那 1 字节就是「stat 之后又长过
 * 上限」的信号,发现就放弃;在限内的增长照常读全,不会悄悄截断 preimage。
 *
 * 返回 null 表示文件超过上限。
 */
async function readPreimageCapped(absolutePath: string): Promise<Buffer | null> {
  const info = await stat(absolutePath);
  if (info.size > MAX_PREIMAGE_BYTES) return null;
  const handle = await open(absolutePath, 'r');
  try {
    // 第一次按 stat 的大小 + 1 读(小文件就只分配这么多),读满说明文件在
    // stat 之后又长了,再按块续读到 EOF 或撞上限。
    const firstWant = Math.min(info.size + 1, MAX_PREIMAGE_BYTES + 1);
    const first = Buffer.allocUnsafe(firstWant);
    const firstRead = await handle.read(first, 0, firstWant, 0);
    if (firstRead.bytesRead > MAX_PREIMAGE_BYTES) return null;
    if (firstRead.bytesRead < firstWant) return first.subarray(0, firstRead.bytesRead);
    const chunks: Buffer[] = [first];
    let total = firstRead.bytesRead;
    while (total <= MAX_PREIMAGE_BYTES) {
      const remaining = MAX_PREIMAGE_BYTES + 1 - total;
      const buf = Buffer.allocUnsafe(Math.min(64 * 1024, remaining));
      const { bytesRead } = await handle.read(buf, 0, buf.length, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_PREIMAGE_BYTES) return null;
      chunks.push(buf.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
}

/**
 * 写文件前就地取 preimage —— 上游本地 turnChangeCaptureHook 的远端等价物。
 *
 * 钩子在工具执行前同步跑,且先于权限判定(bypassPermissions 也拦不住),所以拿到的
 * 一定是改前内容。桌面隔着网络事后追读会输给这次写盘,那条路已经废弃。
 */
function createFileCaptureHooks(
  cwd: string,
  emit: (message: unknown) => void,
): SdkHooks {
  const capture: SdkHookCallback = async (rawInput) => {
    if (typeof rawInput !== 'object' || rawInput === null) return { continue: true };
    const input = rawInput as Record<string, unknown>;
    const toolName = typeof input.tool_name === 'string' ? input.tool_name : '';
    if (!toolName) return { continue: true };

    if (input.hook_event_name === 'PreToolUse') {
      if (!KNOWN_WRITE_TOOLS.has(toolName)) return { continue: true };
      const targetPath = firstToolPath(input.tool_input);
      if (!targetPath) return { continue: true };
      const absolute = isAbsolute(targetPath) ? targetPath : resolvePath(cwd, targetPath);
      try {
        const buf = await readPreimageCapped(absolute);
        emit(
          buf === null
            ? { type: FILE_PREIMAGE_EVENT, data: { path: targetPath, tooLarge: true } }
            : {
                type: FILE_PREIMAGE_EVENT,
                data: { path: targetPath, exists: true, text: buf.toString('utf8') },
              },
        );
      } catch (err) {
        const code = (err as { code?: string }).code;
        emit({
          type: FILE_PREIMAGE_EVENT,
          data:
            code === 'ENOENT'
              ? { path: targetPath, exists: false, text: '' }
              : { path: targetPath, error: code ?? String(err) },
        });
      }
      return { continue: true };
    }

    if (
      input.hook_event_name === 'PostToolUse' ||
      input.hook_event_name === 'PostToolUseFailure'
    ) {
      if (toolName !== 'Bash' && !toolName.startsWith('mcp__')) return { continue: true };
      if (
        toolName === 'Bash' &&
        isReadOnlyBashCommand((input.tool_input as Record<string, unknown> | undefined)?.command)
      ) {
        return { continue: true };
      }
      emit({ type: OPAQUE_WRITE_EVENT, data: { toolName } });
    }
    return { continue: true };
  };

  return {
    PreToolUse: [{ hooks: [capture] }],
    PostToolUse: [{ hooks: [capture] }],
    PostToolUseFailure: [{ hooks: [capture] }],
  };
}

function mergeSdkHooks(...sets: Array<SdkHooks | undefined>): SdkHooks | undefined {
  const merged: SdkHooks = {};
  for (const set of sets) {
    if (!set) continue;
    for (const [event, matchers] of Object.entries(set)) {
      merged[event] = [...(merged[event] ?? []), ...matchers];
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/** maker-core claude-code/subagent-model-access.ts 的远端同款(daemon 端没有 import 该包)。 */
function normalizeSubagentModel(model: string): string {
  const normalized = model.trim().toLowerCase();
  return normalized.endsWith('[1m]')
    ? normalized.slice(0, -'[1m]'.length)
    : normalized;
}

/** 返回 Agent/Task 实际会用的显式模型;缺省 / inherit 都交给 Claude 自己解析。 */
function effectiveSubagentModel(
  forcedModel: string | undefined,
  toolName: string,
  toolInput: unknown,
): string | undefined {
  if (toolName !== 'Agent' && toolName !== 'Task') return undefined;
  const input = typeof toolInput === 'object' && toolInput !== null
    ? toolInput as Record<string, unknown>
    : {};
  const requested = typeof input.model === 'string' ? input.model : '';
  const effectiveModel = normalizeSubagentModel(forcedModel ?? requested);
  return !effectiveModel || effectiveModel === 'inherit' ? undefined : effectiveModel;
}

function subagentModelDenialReason(model: string): string {
  return `Subagent model "${model}" is not available from the current account and provider. Choose an available model, or remove the unavailable override from the Agent call or Subagent Model setting.`;
}

function createToolGuardHooks(
  toolGuards: readonly QueryToolGuard[] | undefined,
  resolveSubagentModelAccess: ((
    toolName: string,
    toolInput: unknown,
  ) => Promise<SubagentModelAccessResult & { model?: string }>) | undefined,
  getSelectionText: () => string,
  getMcpServerNames: () => ReadonlySet<string>,
  onDeny: (toolName: string, guard: QueryToolGuard) => void,
): SdkHooks | undefined {
  if ((!toolGuards || toolGuards.length === 0) && !resolveSubagentModelAccess) return undefined;

  const guardTool: SdkHookCallback = async (rawInput) => {
    if (typeof rawInput !== 'object' || rawInput === null) return { continue: true };
    const input = rawInput as Record<string, unknown>;
    if (input.hook_event_name !== 'PreToolUse' || typeof input.tool_name !== 'string') {
      return { continue: true };
    }
    const toolName = input.tool_name;
    // 账号/模型准入是执行前提,不是用户工具权限,先于既有 toolGuards 判定。
    const modelAccess = await resolveSubagentModelAccess?.(toolName, input.tool_input);
    if (modelAccess?.status === 'denied' && modelAccess.model) {
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: modelAccess.reason?.trim()
            || subagentModelDenialReason(modelAccess.model),
        },
      };
    }
    const guard = findDeniedToolGuard(
      toolGuards,
      toolName,
      getSelectionText(),
      getMcpServerNames(),
      typeof input.agent_id === 'string' ? input.agent_id : undefined,
    );
    if (!guard) return { continue: true };

    onDeny(toolName, guard);
    return {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          guard.denialMessage ?? 'This downstream tool source was not selected.',
      },
    };
  };

  return {
    PreToolUse: [{ hooks: [guardTool] }],
  };
}
