/**
 * AWB cc-mgr client — the original remote Claude path over the AWB WebSocket bridge.
 *
 * The desktop's SSH remote sessions reach the cc-mgr daemon via `nc -U` over
 * SSH (`maker-host/cc-manager-client.ts`). AWB sessions have no SSH host; they
 * reach the same daemon through the AWB Server `/cc-mgr` WebSocket bridge
 * (Phase 1). Everything above the transport is byte-identical: `RpcClient`
 * over a Duplex + `createRemoteQuery`, with approval / oauth-refresh reverse
 * RPCs wired back to the desktop interactionRouter exactly like the SSH path.
 */

import { Duplex } from 'node:stream';

import {
  RpcClient,
  createRemoteQuery,
  METHODS,
  SERVER_METHODS,
  KWORK_HELPER_SOCK_ENV,
} from '@cindy/maker-cc-manager';
import type {
  ApprovalRequestParams,
  ApprovalRequestResult,
  CallbackAttachParams,
  CallbackAttachResult,
  IssueSubmitParams,
  IssueSubmitResult,
  McpProxyParams,
  McpProxyResult,
  McpStreamParams,
  McpStreamResult,
  OAuthRefreshParams,
  OAuthRefreshResult,
  QueryStartParams,
  RemoteQuery,
  SessionListEntry,
  SessionListResult,
} from '@cindy/maker-cc-manager';

import { createLogger } from '../logger.js';
import { refreshAwbSession } from './controlPlane.js';
import { readAwbSessionCredentials } from './store.js';

const log = createLogger('awb/cc-bridge');

/** RPC request timeout — same as maker-host/cc-manager-client. */
const RPC_REQUEST_TIMEOUT_MS = 15_000;
/** Context breakdown is slower than send/interrupt; keep those at 15s. */
const CONTEXT_USAGE_TIMEOUT_MS = 60_000;
/** KILL timeout is wider (daemon drains the consume loop). */
const KILL_RPC_TIMEOUT_MS = 30_000;
/** WebSocket open + hello overall budget. */
const BRIDGE_READY_TIMEOUT_MS = 20_000;
/** After WS open, wait this long for an immediate 4401 / auth_required kick. */
export const BRIDGE_AUTH_SETTLE_MS = 100;

type BridgeSocket = {
  readyState: number;
  OPEN: number;
  send(data: unknown, cb?: (err?: Error) => void): void;
  close(): void;
  terminate(): void;
  on(event: 'message', listener: (data: unknown) => void): void;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
  on(event: 'open', listener: () => void): void;
  off?(event: string, listener: (...args: unknown[]) => void): void;
};

export class AwbCcBridgeError extends Error {
  readonly code: string;
  constructor(message: string, code = 'awb_cc_bridge_error') {
    super(message);
    this.name = 'AwbCcBridgeError';
    this.code = code;
  }
}

function wsPayloadText(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (Buffer.isBuffer(raw)) return raw.toString('utf8').trim();
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8').trim();
  return '';
}

/** Node expired tickets are accepted then kicked with this JSON + close 4401. */
export function isAwbCcMgrUnauthorizedPayload(raw: unknown): boolean {
  const text = wsPayloadText(raw);
  if (!text) return false;
  try {
    const parsed = JSON.parse(text) as { code?: unknown; error?: unknown };
    return parsed.code === 'auth_required' || parsed.error === 'unauthorized';
  } catch {
    return false;
  }
}

export type AwbCcMgrPostOpenResult =
  | { kind: 'ready' }
  | { kind: 'unauthorized' }
  | { kind: 'closed'; code: number; reason: string };

/**
 * After the WebSocket handshake, the node may still kick an expired ticket
 * with `auth_required` + close 4401. Wait briefly before writing hello.
 */
export function watchAwbCcMgrAuthKick(ws: BridgeSocket): {
  result: Promise<AwbCcMgrPostOpenResult>;
  settle: (settleMs?: number) => Promise<AwbCcMgrPostOpenResult>;
} {
  let settled = false;
  let finish!: (result: AwbCcMgrPostOpenResult) => void;
  const result = new Promise<AwbCcMgrPostOpenResult>((resolve) => {
    finish = (next) => {
      if (settled) return;
      settled = true;
      ws.off?.('message', onMessage);
      ws.off?.('close', onClose);
      resolve(next);
    };
  });
  const onMessage = (data: unknown): void => {
    if (isAwbCcMgrUnauthorizedPayload(data)) finish({ kind: 'unauthorized' });
  };
  const onClose = (code: unknown, reason?: unknown): void => {
    const numericCode = typeof code === 'number' ? code : 0;
    const text = wsPayloadText(reason);
    if (numericCode === 4401 || isAwbCcMgrUnauthorizedPayload(text)) {
      finish({ kind: 'unauthorized' });
      return;
    }
    finish({ kind: 'closed', code: numericCode, reason: text });
  };
  ws.on('message', onMessage);
  ws.on('close', onClose as (code: number, reason: Buffer) => void);
  const settle = async (settleMs = BRIDGE_AUTH_SETTLE_MS): Promise<AwbCcMgrPostOpenResult> => {
    if (settled) return result;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, settleMs);
      timer.unref?.();
    });
    if (!settled) {
      if (ws.readyState === ws.OPEN) finish({ kind: 'ready' });
      else finish({ kind: 'closed', code: 0, reason: 'websocket not open' });
    }
    return result;
  };
  return { result, settle };
}

export function waitForAwbCcMgrPostOpen(
  ws: BridgeSocket,
  opts: { settleMs?: number } = {},
): Promise<AwbCcMgrPostOpenResult> {
  return watchAwbCcMgrAuthKick(ws).settle(opts.settleMs);
}

function closeDetail(code: number, reason: string): string {
  const text = reason.trim();
  if (code && text) return ` close ${code} ${text}`;
  if (code) return ` close ${code}`;
  if (text) return ` ${text}`;
  return '';
}

/** Wrap a `ws`-compatible WebSocket into a Node Duplex for RpcClient. */
export function wsToDuplex(ws: BridgeSocket): Duplex {
  const duplex = new Duplex({
    read() {
      /* push-driven */
    },
    write(chunk: Buffer, _enc, cb) {
      if (ws.readyState === ws.OPEN) {
        ws.send(chunk, (err) => cb(err ?? null));
      } else {
        cb(new Error('websocket not open'));
      }
    },
    final(cb) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      cb();
    },
    destroy(err, cb) {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
      cb(err);
    },
  });
  ws.on('message', (data) => {
    duplex.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
  });
  ws.on('close', (code, reason) => {
    const message = code === 4410 ? reason.toString('utf8').trim() : '';
    duplex.destroy(message ? new Error(message) : undefined);
  });
  ws.on('error', (err) => duplex.destroy(err));
  // RpcClient.dispose() 会摘掉它挂的 error 监听。之后连接关掉时，还在压缩中的写入、4410 关闭原因
  // 都会把错误交给这个流；没人接，Node 就把它当 uncaughtException 打掉整个主进程。
  duplex.on('error', (err) => log.debug('awb cc-mgr bridge stream error', { error: err.message }));
  return duplex;
}

/**
 * Open a WebSocket to the AWB Server `/cc-mgr` bridge (Bearer auth), then run
 * the standard cc-mgr handshake. Returns `{ ws, client, dispose }`; the caller
 * turns the connected `RpcClient` into a `RemoteQuery` via `openAwbCcQuery`.
 */
interface AwbCcBridge {
  ws: BridgeSocket;
  client: RpcClient;
  dispose: () => void;
}

function disposeBridgeQuietly(bridge: AwbCcBridge): void {
  try {
    bridge.dispose();
  } catch {
    /* ignore */
  }
}

export async function openAwbCcBridge(
  path: string = '/cc-mgr',
  refreshed = false,
): Promise<AwbCcBridge> {
  const credentials = readAwbSessionCredentials();
  if (!credentials) {
    throw new AwbCcBridgeError('AWB session not configured', 'not_configured');
  }
  const { WebSocket } = await import('ws');
  const wsUrl = credentials.nodeUrl.replace(/^http/, 'ws').replace(/\/+$/, '') + path;
  const ws = new WebSocket(wsUrl, {
    headers: { Authorization: `Bearer ${credentials.nodeAccessToken}` },
  });
  const authKick = watchAwbCcMgrAuthKick(ws as never);

  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new AwbCcBridgeError(
          `cc-mgr bridge open timeout (${BRIDGE_READY_TIMEOUT_MS}ms)`,
          'bridge_timeout',
        ),
      );
    }, BRIDGE_READY_TIMEOUT_MS);
    ws.on('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.on('unexpected-response', (_request, response) => {
      clearTimeout(timer);
      reject(
        new AwbCcBridgeError(
          `cc-mgr bridge rejected (${response.statusCode})`,
          response.statusCode === 401 ? 'node_unauthorized' : 'bridge_rejected',
        ),
      );
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(new AwbCcBridgeError(`cc-mgr bridge error: ${err.message}`, 'bridge_error'));
    });
  });

  const retryAfterRefresh = async (): Promise<AwbCcBridge> => {
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
    await refreshAwbSession();
    return openAwbCcBridge(path, true);
  };

  try {
    await ready;
  } catch (err) {
    if (err instanceof AwbCcBridgeError && err.code === 'node_unauthorized' && !refreshed) {
      log.info('awb cc-mgr handshake unauthorized; refreshing node token');
      return retryAfterRefresh();
    }
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
    throw err;
  }

  const postOpen = await authKick.settle();
  if (postOpen.kind === 'unauthorized') {
    if (!refreshed) {
      log.info('awb cc-mgr kicked after open; refreshing node token');
      return retryAfterRefresh();
    }
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
    throw new AwbCcBridgeError('cc-mgr bridge unauthorized', 'node_unauthorized');
  }
  if (postOpen.kind === 'closed') {
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
    throw new AwbCcBridgeError(
      `cc-mgr bridge closed before hello${closeDetail(postOpen.code, postOpen.reason)}`,
      'bridge_closed',
    );
  }

  const duplex = wsToDuplex(ws as never);
  const client = new RpcClient(duplex, {
    onError: (err) => log.warn('awb cc-mgr bridge client error', { error: err.message }),
    onClose: () => log.debug('awb cc-mgr bridge closed'),
  });

  const helloCloseRef: { current: { code: number; reason: string } | null } = { current: null };
  const onHelloClose = (code: unknown, reason?: unknown): void => {
    helloCloseRef.current = {
      code: typeof code === 'number' ? code : 0,
      reason: wsPayloadText(reason),
    };
  };
  ws.on('close', onHelloClose as (code: number, reason: Buffer) => void);

  try {
    const hello = await client.hello({ timeoutMs: RPC_REQUEST_TIMEOUT_MS });
    log.info('awb cc-mgr hello ok', {
      protocolVersion: hello.protocolVersion,
      managerVersion: hello.managerVersion,
    });
  } catch (err) {
    client.dispose();
    const unauthorized =
      helloCloseRef.current?.code === 4401 ||
      isAwbCcMgrUnauthorizedPayload(helloCloseRef.current?.reason) ||
      /auth_required|unauthorized/i.test(err instanceof Error ? err.message : String(err));
    if (unauthorized && !refreshed) {
      log.info('awb cc-mgr hello unauthorized; refreshing node token');
      return retryAfterRefresh();
    }
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
    const helloClose = helloCloseRef.current;
    const detail = helloClose ? closeDetail(helloClose.code, helloClose.reason) : '';
    throw new AwbCcBridgeError(
      `cc-mgr hello failed: ${err instanceof Error ? err.message : String(err)}${detail}`,
      unauthorized ? 'node_unauthorized' : 'hello_failed',
    );
  } finally {
    ws.off?.('close', onHelloClose);
  }

  return {
    ws: ws as never,
    client,
    dispose: () => {
      client.dispose();
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    },
  };
}

/** 回连专用桥的句柄。`env` 直接写进引擎侧的 MCP server 配置。 */
export interface AwbCcCallbackBridgeHandle {
  /** 节点上回连型 bundle 的子进程 env(含 CC_MGR_SOCK + CC_MGR_SESSION_ID)。 */
  env: Record<string, string>;
  dispose: () => void;
}

const CALLBACK_BRIDGE_PATH = '/cc-mgr?role=callback';

/**
 * 只为「回连」开一条 cc-mgr 桥 —— 给 agent 不跑在 cc-mgr 上的会话用(当前:codex)。
 *
 * codex 的 agent 在官方 app-server 里,不经 cc-mgr;但它在节点上拉起的那些回连型
 * MCP bundle(kwork_issue + 七个桌面能力代理)只认 `CC_MGR_SOCK`,连的仍是
 * cc-mgr 的 unix socket。所以桌面要另开一条连接,做两件事:
 *
 *   1. `callback/attach` 把 sessionId 登记到这条连接上 —— daemon 收到 bundle 的
 *      `mcpProxy/call` / `issue/submit` 时才知道该 reverse-RPC 给谁;
 *   2. 拿回 daemon 侧算好的整份回连 env,由调用方写进 codex 的 MCP 配置(Claude
 *      那边这一步由 daemon 直接注进子进程,codex 链路里没有 daemon,只能这样传)。
 *
 * 掉线会自动重连并重新 attach:掉了不重连的表现不是报错,而是这个会话的桌面能力
 * 工具从某一刻起全部返回 HOST_NOT_READY。
 *
 * 连接带 `role=callback`:节点据此不过 Claude 的凭证闸和升级闸 —— 节点没有 Claude
 * 订阅、或 Claude 正在升级,都不该影响 codex 的桌面工具。
 */
export async function openAwbCcCallbackBridge(opts: {
  sessionId: string;
  onIssueSubmit: (params: IssueSubmitParams) => Promise<IssueSubmitResult>;
  onMcpProxy: (params: McpProxyParams) => Promise<McpProxyResult>;
  onMcpStream: (params: McpStreamParams) => Promise<McpStreamResult>;
}): Promise<AwbCcCallbackBridgeHandle> {
  let disposed = false;
  let transport = await openAwbCcBridge(CALLBACK_BRIDGE_PATH);

  const wireHandlers = (client: RpcClient): void => {
    client.setRequestHandler(SERVER_METHODS.ISSUE_SUBMIT, async (params) => {
      const p = params as IssueSubmitParams;
      try {
        return await opts.onIssueSubmit(p);
      } catch (err) {
        const message = (err as Error)?.message ?? 'issue submit handler threw';
        log.warn('awb callback issue submit handler threw', {
          sessionId: p.sessionId,
          error: message,
        });
        // 与 Claude 那条路同码:桌面这一端没能把这次提交办成,对模型的语义是
        // 「宿主没准备好」,不是「用户取消了」。
        return { ok: false, errorCode: 'HOST_NOT_READY', message } satisfies IssueSubmitResult;
      }
    });
    client.setRequestHandler(SERVER_METHODS.MCP_PROXY, async (params) => {
      const p = params as McpProxyParams;
      try {
        return await opts.onMcpProxy(p);
      } catch (err) {
        const message = (err as Error)?.message ?? 'mcp proxy handler threw';
        log.warn('awb callback mcp proxy handler threw', {
          sessionId: p.sessionId,
          server: p.server,
          error: message,
        });
        return { ok: false, errorCode: 'CALL_FAILED', message } satisfies McpProxyResult;
      }
    });
    client.setRequestHandler(SERVER_METHODS.MCP_STREAM, async (params) => {
      const p = params as McpStreamParams;
      try {
        return await opts.onMcpStream(p);
      } catch (err) {
        const message = (err as Error)?.message ?? 'mcp stream handler threw';
        log.warn('awb callback mcp stream handler threw', {
          sessionId: p.sessionId,
          server: p.server,
          error: message,
        });
        return { ok: false, errorCode: 'CALL_FAILED', message } satisfies McpStreamResult;
      }
    });
  };

  const attach = async (client: RpcClient): Promise<Record<string, string>> => {
    const result = await client.request<CallbackAttachResult>(
      METHODS.CALLBACK_ATTACH,
      { sessionId: opts.sessionId } satisfies CallbackAttachParams,
      { timeoutMs: RPC_REQUEST_TIMEOUT_MS },
    );
    const env = result?.env;
    if (!env || typeof env[KWORK_HELPER_SOCK_ENV] !== 'string') {
      throw new AwbCcBridgeError(
        'cc-mgr callback/attach returned no回连 env (daemon too old?)',
        'hello_failed',
      );
    }
    return env;
  };

  const watchForReconnect = (current: AwbCcBridge): void => {
    current.ws.on('close', () => {
      if (disposed) return;
      void (async () => {
        // 节点重启要好几分钟,重试不设上限:放弃了这个会话的桌面工具就再也回不来。
        for (let attempt = 0; !disposed; attempt += 1) {
          await new Promise((r) => setTimeout(r, Math.min(1000 * 2 ** attempt, 15_000)));
          if (disposed) return;
          // 新桥 attach 成功之前不挂到 transport 上:这一轮失败、或期间 handle 被
          // dispose,都由这里收掉,否则它既没人回收,daemon 也会继续往它路由回连。
          let next: AwbCcBridge | null = null;
          try {
            next = await openAwbCcBridge(CALLBACK_BRIDGE_PATH);
            if (!disposed) {
              wireHandlers(next.client);
              await attach(next.client);
            }
            if (disposed) {
              disposeBridgeQuietly(next);
              return;
            }
            transport = next;
            watchForReconnect(next);
            log.info('awb cc-mgr callback bridge reconnected', { sessionId: opts.sessionId });
            return;
          } catch (err) {
            if (next) disposeBridgeQuietly(next);
            log.warn('awb cc-mgr callback bridge reconnect failed', {
              sessionId: opts.sessionId,
              attempt: attempt + 1,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      })();
    });
  };

  wireHandlers(transport.client);
  let env: Record<string, string>;
  try {
    env = await attach(transport.client);
  } catch (err) {
    disposeBridgeQuietly(transport);
    throw err;
  }
  watchForReconnect(transport);
  log.info('awb cc-mgr callback bridge attached', {
    sessionId: opts.sessionId,
    sock: env[KWORK_HELPER_SOCK_ENV],
  });

  return {
    env,
    dispose: () => {
      disposed = true;
      try {
        transport.dispose();
      } catch {
        /* ignore */
      }
    },
  };
}

/** Lifecycle handle for one AWB cc-mgr session. */
export interface AwbCcSessionHandle {
  remoteQuery: RemoteQuery;
  dispose: () => Promise<void>;
  detach: () => Promise<void>;
}

/**
 * Open (or reattach) an AWB cc-mgr session. Mirrors `openCcManagerSession`
 * from maker-host/cc-manager-client.ts, except the transport is the AWB
 * WebSocket bridge instead of SSH.
 */
export async function openAwbCcManagerSession(opts: {
  sessionId: string;
  startParams: QueryStartParams;
  /** Absolute path of the `claude` shim on the AWB Server (Docker: /usr/local/bin/claude). */
  claudeBinaryPath: string;
  /**
   * 强制 fresh start:daemon 侧 session alive 时也先 kill 再走 start 路径 (而非
   * attach)。用于两件事:
   *
   *  - app 重启后首轮 MCP 注入:旧 SDK 持有的 mcp-session-id 在新 bridge 已不
   *    存在,attach 会让协同 MCP 的每次调用 404 且 SDK 不会自动重新 initialize;
   *  - maker-core 的重建路径(rewind 三件套 / invalid-resume 自愈 / cancelled-
   *    continuation):调用方已经 close 过旧 query,但 daemon 侧 close 是异步的。
   *    此时 attach 会**静默丢掉** startParams 里的 resumeSessionAt / forkSession,
   *    而旧 query 随后退出又把刚 attach 的流切断 → 用户看到
   *    [REMOTE_DAEMON_CLOSED]。fresh start 经 startParams.resumeSdkSessionId
   *    恢复上下文(远端 cc CLI session 文件持久化在远端机器上)。
   *
   * 首次 build(App 未重启、正常发消息)不要传:此时要的正是 attach 回活着的
   * query, 续用同一条流。
   */
  forceFreshQuery?: boolean;
  /** 在 start/attach 前恢复与 daemon 实例一致的桌面 MCP 供给。 */
  onSessionResolved?: (attached: boolean) => void;
  /**
   * 强制 fresh start 时,等旧 session 真正退出(consume loop 结束)的预算上限。
   * 仅供测试注入;生产走默认 30s。
   */
  forceFreshKillWaitMs?: number;
  onApprovalRequest?: (params: ApprovalRequestParams) => Promise<ApprovalRequestResult>;
  onOAuthRefresh?: (params: OAuthRefreshParams) => Promise<OAuthRefreshResult>;
  /**
   * 节点上的 kwork_issue 调了 submit_feedback。桌面在这里弹确认卡并提交 ——
   * /issue 的确认卡、脱敏、客户端版本/OS/界面语言只存在于桌面, 节点执行不了。
   */
  onIssueSubmit?: (params: IssueSubmitParams) => Promise<IssueSubmitResult>;
  /**
   * 节点上的 kwork_browser bundle 收到 tools/list 或 tools/call。桌面在这里用
   * 进程内的同名 MCP server 真正执行 —— 浏览器和登录态都在用户这台电脑上。
   */
  onMcpProxy?: (params: McpProxyParams) => Promise<McpProxyResult>;
  /**
   * 节点上代理用户自定义本机 MCP 的壳收到 push 或 pull。桌面在这里真正 spawn
   * 用户配置的本机命令,原样搬运字节 —— 见 mcp-integrations/customMcpStream.ts。
   */
  onMcpStream?: (params: McpStreamParams) => Promise<McpStreamResult>;
}): Promise<AwbCcSessionHandle> {
  /**
   * 当前这条桥。断线重连会整条换掉(新 WebSocket + 新 RpcClient),所以后面
   * 一律走 `transport.client`,不要把它解构成常量。
   */
  const bridgePath = `/cc-mgr?session_id=${encodeURIComponent(opts.startParams.awbSessionId ?? '')}`;
  let transport = await openAwbCcBridge(bridgePath);

  const startParamsWithBinary: QueryStartParams = {
    ...opts.startParams,
    extraOptions: {
      ...(opts.startParams.extraOptions ?? {}),
      pathToClaudeCodeExecutable: opts.claudeBinaryPath,
    },
  };

  // Register reverse-RPC handlers — same shapes as the SSH path.
  // 重连后必须整套重新注册:handler 挂在 RpcClient 实例上,换了连接就没了,
  // 漏注册的表现是审批弹不出来 / MCP 代理静默拒绝,而不是报错。
  const wireHandlers = (client: RpcClient): void => {
    client.setRequestHandler(SERVER_METHODS.APPROVAL_REQUEST, async (params) => {
      const p = params as ApprovalRequestParams;
      if (opts.onApprovalRequest) {
        try {
          return await opts.onApprovalRequest(p);
        } catch (err) {
          log.warn('awb approval request handler rejected', {
            kind: p.kind,
            error: (err as Error)?.message,
          });
          return {
            kind: p.kind,
            behavior: 'deny',
            reason: (err as Error)?.message ?? 'handler error',
          } satisfies ApprovalRequestResult;
        }
      }
      return {
        kind: p.kind,
        behavior: 'deny',
        reason: 'no approval handler registered',
      } satisfies ApprovalRequestResult;
    });

    client.setRequestHandler(SERVER_METHODS.ISSUE_SUBMIT, async (params) => {
      const p = params as IssueSubmitParams;
      if (!opts.onIssueSubmit) {
        return {
          ok: false,
          errorCode: 'HOST_NOT_READY',
          message: 'no issue submit handler registered',
        } satisfies IssueSubmitResult;
      }
      try {
        return await opts.onIssueSubmit(p);
      } catch (err) {
        const message = (err as Error)?.message ?? 'issue submit handler threw';
        log.warn('awb issue submit handler threw', { sessionId: p.sessionId, error: message });
        return { ok: false, errorCode: 'HOST_NOT_READY', message } satisfies IssueSubmitResult;
      }
    });

    client.setRequestHandler(SERVER_METHODS.MCP_PROXY, async (params) => {
      const p = params as McpProxyParams;
      if (!opts.onMcpProxy) {
        return {
          ok: false,
          errorCode: 'HOST_NOT_READY',
          message: 'no mcp proxy handler registered',
        } satisfies McpProxyResult;
      }
      try {
        return await opts.onMcpProxy(p);
      } catch (err) {
        const message = (err as Error)?.message ?? 'mcp proxy handler threw';
        log.warn('awb mcp proxy handler threw', {
          sessionId: p.sessionId,
          server: p.server,
          error: message,
        });
        return { ok: false, errorCode: 'CALL_FAILED', message } satisfies McpProxyResult;
      }
    });

    client.setRequestHandler(SERVER_METHODS.MCP_STREAM, async (params) => {
      const p = params as McpStreamParams;
      if (!opts.onMcpStream) {
        return {
          ok: false,
          errorCode: 'HOST_NOT_READY',
          message: 'no mcp stream handler registered',
        } satisfies McpStreamResult;
      }
      try {
        return await opts.onMcpStream(p);
      } catch (err) {
        const message = (err as Error)?.message ?? 'mcp stream handler threw';
        log.warn('awb mcp stream handler threw', {
          sessionId: p.sessionId,
          server: p.server,
          error: message,
        });
        return { ok: false, errorCode: 'CALL_FAILED', message } satisfies McpStreamResult;
      }
    });

    client.setRequestHandler(SERVER_METHODS.OAUTH_REFRESH, async (params) => {
      const p = params as OAuthRefreshParams;
      if (opts.onOAuthRefresh) {
        try {
          return await opts.onOAuthRefresh(p);
        } catch (err) {
          log.warn('awb oauth refresh handler rejected', {
            sessionId: p.sessionId,
            error: (err as Error)?.message,
          });
          return { token: null } satisfies OAuthRefreshResult;
        }
      }
      return { token: null } satisfies OAuthRefreshResult;
    });
  };

  /** 打开失败或 handle 已 dispose/detach:不再重连,在途重连开出的新桥当场收掉。 */
  let abandoned = false;

  /**
   * 断线重连:重开一条桥、重挂 handler,交给 RemoteQuery 去 `sinceSeq` 续。
   * 旧桥已经死了,dispose 只是清计时器和 socket,best-effort。
   */
  const reopen = async (): Promise<RpcClient> => {
    if (abandoned) throw new Error('awb cc-mgr session abandoned; not reconnecting');
    log.warn('awb cc-mgr bridge dropped, reconnecting', { sessionId: opts.sessionId });
    disposeBridgeQuietly(transport);
    const next = await openAwbCcBridge(bridgePath);
    if (abandoned) {
      disposeBridgeQuietly(next);
      throw new Error('awb cc-mgr session abandoned; not reconnecting');
    }
    transport = next;
    wireHandlers(transport.client);
    log.info('awb cc-mgr bridge reconnected', { sessionId: opts.sessionId });
    return transport.client;
  };

  // 从这里到拿到 RemoteQuery 的任一步失败都要收掉桥,写法对齐 SSH 版
  // (maker-host/cc-manager-client.ts 的 catch → dispose → rethrow)。
  let remoteQuery: RemoteQuery;
  let existing: SessionListEntry | undefined;
  let killAliveForFresh: boolean;
  try {
    wireHandlers(transport.client);

    // start-vs-attach: reuse the same registry reconciliation as the SSH path.
    const list = await transport.client.request<SessionListResult>(
      METHODS.SESSION_LIST,
      {},
      {
        timeoutMs: RPC_REQUEST_TIMEOUT_MS,
      },
    );
    const listedSession = list.sessions.find((s) => s.sessionId === opts.sessionId);

    if (listedSession && !listedSession.alive) {
      await transport.client
        .request(
          METHODS.SESSION_KILL,
          { sessionId: opts.sessionId },
          { timeoutMs: RPC_REQUEST_TIMEOUT_MS },
        )
        .catch(() => undefined);
      log.info('awb cc-mgr: dead session killed (fresh start)', { sessionId: opts.sessionId });
    }

    // forceFreshQuery:alive 也 kill + fresh。语义与实现对齐 SSH 侧
    // (maker-host/cc-manager-client.ts 的 killAliveForFresh) —— 那里是 app 重启
    // 后的 MCP 代际刷新,这边还多一条:maker-core 的 rewind/invalid-resume 重建。
    // 两条路要的都是「拿全新 query」,只是理由不同。
    killAliveForFresh = listedSession?.alive === true && opts.forceFreshQuery === true;
    if (killAliveForFresh) {
      // kill 失败不得吞错继续:旧 session 仍 alive 时 fresh start 必撞
      // SESSION_ALREADY_EXISTS,且后续重试沿同一路径永久卡死。让错误上抛 →
      // open 失败 → 调用方状态不提交,下次重试仍带 forceFreshQuery 重试 kill。
      //
      // 这里必须用 KILL_RPC_TIMEOUT_MS 而不是 RPC_REQUEST_TIMEOUT_MS:registry.kill
      // 同步等 consume loop 退出(interrupt 无效时升级 query.close() 终止子进程,
      // 最长 watchdog 10s + grace 5s),15s 的通用请求超时会在 daemon 正常但慢退出时
      // 误判超时 —— 而超时后我们既不能降级 attach(见下),也无法确认旧 session 死活。
      await transport.client.request(
        METHODS.SESSION_KILL,
        { sessionId: opts.sessionId },
        { timeoutMs: KILL_RPC_TIMEOUT_MS },
      );
      // registry.kill 对 alive session 是异步终止(consume loop 退出后才移除),
      // 此处轮询只是 belt-and-braces,兜住旧 daemon(无同步 kill)的慢退出。
      // 退避 (150ms→1s),总预算 30s。
      //
      // 超时只能上抛,不得降级 attach:kill 已 end 输入队列,AsyncQueue.push 在 end
      // 后静默丢弃 —— attach 到仍在退出中的 query 会吞掉用户消息(表现为"发了没
      // 反应",比直接报错更难排查)。慢退出场景由调用方重试自然覆盖(重试时 query
      // 多已退出);consume loop 永不退出是 daemon 病态,任何客户端策略都无法恢复。
      // 错误信息给出可操作指引(重启节点 cc-mgr)。
      const killWaitDeadline = Date.now() + (opts.forceFreshKillWaitMs ?? 30_000);
      let pollDelayMs = 150;
      for (;;) {
        const after = await transport.client.request<SessionListResult>(
          METHODS.SESSION_LIST,
          {},
          { timeoutMs: RPC_REQUEST_TIMEOUT_MS },
        );
        const stillAlive =
          after.sessions.find((s) => s.sessionId === opts.sessionId)?.alive === true;
        if (!stillAlive) break;
        if (Date.now() > killWaitDeadline) {
          throw new Error(
            `awb cc-mgr: session ${opts.sessionId} still alive 30s after kill (forced fresh) — ` +
              `the daemon's consume loop did not exit; retry shortly, or restart the node cc-mgr ` +
              `daemon if it persists (a wedged consume loop cannot be recovered from the client side)`,
          );
        }
        await new Promise((r) => setTimeout(r, pollDelayMs));
        pollDelayMs = Math.min(pollDelayMs * 2, 1_000);
      }
      log.info('awb cc-mgr: alive session killed for forced fresh start', {
        sessionId: opts.sessionId,
        daemonLastSeq: listedSession?.lastSeq,
      });
    }

    existing =
      listedSession?.alive && !killAliveForFresh ? listedSession : undefined;
    opts.onSessionResolved?.(existing !== undefined);
    remoteQuery = existing
      ? await createRemoteQuery({
          client: transport.client,
          sessionId: opts.sessionId,
          attach: { sinceSeq: existing.lastSeq },
          onReplayLossy: (result) => {
            log.warn('awb cc-mgr replay buffer lossy during reattach', {
              sessionId: opts.sessionId,
              currentSeq: result.currentSeq,
            });
          },
          reopen,
          rpcTimeoutMs: RPC_REQUEST_TIMEOUT_MS,
          contextUsageTimeoutMs: CONTEXT_USAGE_TIMEOUT_MS,
        })
      : await createRemoteQuery({
          client: transport.client,
          sessionId: opts.sessionId,
          startParams: startParamsWithBinary,
          onReplayLossy: (result) => {
            log.warn('awb cc-mgr replay buffer lossy during reconnect', {
              sessionId: opts.sessionId,
              currentSeq: result.currentSeq,
            });
          },
          reopen,
          rpcTimeoutMs: RPC_REQUEST_TIMEOUT_MS,
          contextUsageTimeoutMs: CONTEXT_USAGE_TIMEOUT_MS,
        });
  } catch (err) {
    abandoned = true;
    disposeBridgeQuietly(transport);
    throw err;
  }

  if (existing) {
    log.info('awb cc-mgr: reattached to existing session', { sessionId: opts.sessionId });
  } else if (killAliveForFresh) {
    log.info('awb cc-mgr: fresh start after killing alive session (forceFreshQuery)', {
      sessionId: opts.sessionId,
    });
  }

  /**
   * 抓一份「原始」close / detach —— 必须在返回之前,不能在上面的 dispose 里回读
   * `remoteQuery.close()`。
   *
   * 调用方(awb-cc.ts 与 maker-host/index.ts)回来就用
   * `Object.assign(remoteQuery, { close: dispose })` 把同一个对象的 close 属性
   * 换成 dispose —— 好让 maker-core 只调它认得的 Query.close() 就把整条传输收掉。
   * 一旦 dispose 里回读那个属性,就是 close → dispose → close 自己咬自己:
   * 爆栈 "Maximum call stack size exceeded",**爆在 query/close 发出去之前**,于是
   * 旧 RemoteQuery 的 close 订阅没退、断线重连回调还挂着。dispose 紧接着关传输
   * 触发那次回调 → 1s 后退避重连 → 对同一个 sessionId 做 session/attach,把刚重建
   * 好的新 Query 顶掉 → 用户看到 [REMOTE_DAEMON_CLOSED]。
   *
   * SSH 那条路(maker-host/cc-manager-client.ts)早就在同一个位置记着这个坑;AWB
   * 这条路当时漏了。detach 同理 —— 它原先只关传输、不结束 RemoteQuery,同样会把
   * 重连回调留在原地。
   */
  const originalRemoteQueryClose = remoteQuery.close.bind(remoteQuery);
  const originalRemoteQueryDetach = remoteQuery.detach.bind(remoteQuery);

  return {
    remoteQuery,
    dispose: async () => {
      abandoned = true;
      try {
        await originalRemoteQueryClose();
      } catch (err) {
        log.debug('awb cc-mgr remoteQuery.close best-effort', {
          sessionId: opts.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      transport.dispose();
    },
    detach: async () => {
      abandoned = true;
      try {
        await originalRemoteQueryDetach();
      } catch (err) {
        log.debug('awb cc-mgr remoteQuery.detach best-effort', {
          sessionId: opts.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      transport.dispose();
    },
  };
}
