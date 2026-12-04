/**
 * customMcpStream —— 用户自定义本机 MCP(stdio 类型)的原样字节隧道桌面端。
 *
 * 背景:desktopMcpProxy.ts 那条"listTools/callTool 语义转发"通道是为 Kwork
 * 自己写的、有固定 schema 的内置能力设计的——桌面这边永远是一个进程内的
 * McpServer 实例在真正回答。用户自己配的本机命令完全是另一回事:那是一个真实
 * 的外部进程,协议里用了 tools 之外的什么消息(resources、notifications、
 * sampling)桌面没法预判,也没有必要重新实现一遍 MCP server 语义。
 *
 * 所以这条通道换了个模型:不转发"语义调用",只原样转发"一行 MCP JSON-RPC
 * 消息"。执行节点上的纯壳把 Claude 写来的每一行 push 给这里,这里写进真实
 * 子进程的 stdin;子进程 stdout 吐出的每一行,纯壳靠不断 pull(长轮询,见
 * {@link MCP_STREAM_PULL_TIMEOUT_MS})取回去回给 Claude。协议内容完全不解释,
 * 保真度等于本机直连。
 *
 * MCP Apps Host 就绪时,隧道另一端换成它的 SDK facade(mcp-apps/serverProxy.ts),
 * 由 facade 去 spawn 同一条本机命令、按 MCP 协议逐条转发(只给 View 用的工具不暴露给模型),工具返回 `ui://` 资源时 Host 存
 * 卡片、聊天里渲染交互卡片,AWB 的 Claude 与 Codex 会话都一样。Host 不可用时退回
 * 直接 spawn。远程(http/sse)MCP 在 AWB 下由 Server 直连,不走这条隧道。
 */

import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';

// 和官方 MCP SDK 的 StdioClientTransport 一样用 cross-spawn:Windows 上用户照文档
// 写的 `npx` / `pnpm` 其实是 .cmd 包装,裸 spawn 找不到(ENOENT)、写成 npx.cmd 又被
// Node 拒绝(EINVAL),cross-spawn 按 PATHEXT 解析并经 cmd.exe 转义参数去起。
import spawn from 'cross-spawn';

import { MCP_STREAM_PULL_TIMEOUT_MS, type McpStreamParams, type McpStreamResult } from '@cindy/maker-cc-manager';
import type { AgentKind, McpProviderContext } from '@cindy/maker-core';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { JSONRPCMessageSchema, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

import { readAppServer } from '../mcp-apps/runtime.js';
import { createAppServerProxy } from '../mcp-apps/serverProxy.js';

import { createLogger } from '../logger.js';

const log = createLogger('mcp/customMcpStream');

/** 内部长轮询等待上限:必须小于 daemon 那侧给 pull 的转发超时,才能优雅返回而不是被上游判超时。 */
const PULL_WAIT_MS = Math.max(MCP_STREAM_PULL_TIMEOUT_MS - 5_000, 5_000);

export interface CustomStdioMcpConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export type CustomStdioMcpResolver = (name: string) => CustomStdioMcpConfig | undefined;

let resolveStdioConfig: CustomStdioMcpResolver = () => undefined;

/**
 * 由 maker-host 在装配自定义 MCP 注册表时注册(与 desktopMcpProxy 的
 * setDesktopMcpProxyProviderResolver 同一种接线方式)。未注册或找不到该 id
 * 时,视为"这个本机 MCP 不存在",新连接一律 HOST_NOT_READY。
 */
export function setCustomStdioMcpResolver(resolver: CustomStdioMcpResolver): void {
  resolveStdioConfig = resolver;
}

interface PendingPull {
  resolve: (line: string | null) => void;
}

interface StreamEntry {
  /** 把纯壳转来的一行交给另一端(子进程 stdin 或进程内 facade)。 */
  write(line: string): void;
  /** 会话结束时收掉另一端(杀子进程 / 关 facade)。 */
  kill(): void;
  /** 子进程已经吐出、还没被 pull 走的行(FIFO)。纯壳是串行 pull 的,正常不会攒多条。 */
  pending: string[];
  /** 当前正等待"下一行"的 pull 请求,同一时刻至多一个。 */
  waiter: PendingPull | null;
  closed: boolean;
  closeReason: string;
}

/** key = `${sessionId}::${server}`。会话结束时按 sessionId 前缀清理。 */
const entries = new Map<string, StreamEntry>();

function entryKey(sessionId: string, server: string): string {
  return `${sessionId}::${server}`;
}

function resolveWaiter(entry: StreamEntry, line: string | null): void {
  const waiter = entry.waiter;
  if (!waiter) return;
  entry.waiter = null;
  waiter.resolve(line);
}

function closeEntry(entry: StreamEntry, reason: string): void {
  if (entry.closed) return;
  entry.closed = true;
  entry.closeReason = reason;
  resolveWaiter(entry, null);
}

function spawnEntry(sessionId: string, server: string, config: CustomStdioMcpConfig): StreamEntry {
  const child = spawn(config.command, config.args ?? [], {
    env: { ...process.env, ...(config.env ?? {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
  }) as ChildProcessWithoutNullStreams;
  const entry: StreamEntry = {
    write: (line) => {
      child.stdin.write(line + '\n');
    },
    kill: () => {
      child.kill();
    },
    pending: [],
    waiter: null,
    closed: false,
    closeReason: '',
  };

  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    if (entry.waiter) {
      resolveWaiter(entry, line);
    } else {
      entry.pending.push(line);
    }
  });

  // stderr 不是 MCP 协议的一部分(协议消息只走 stdout),子进程自己往 stderr
  // 写什么是它的调试日志,截断后记本机日志,不回传给模型——回传了也是噪音。
  child.stderr.on('data', (chunk: Buffer) => {
    log.warn('custom stdio mcp wrote to stderr', {
      sessionId,
      server,
      chunk: chunk.toString('utf8').slice(0, 2000),
    });
  });

  child.on('exit', (code, signal) => {
    if (!entry.closed) log.info('custom stdio mcp exited', { sessionId, server, code, signal });
    closeEntry(entry, `本机进程已退出(code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
  });
  child.on('error', (err) => {
    log.warn('custom stdio mcp failed to start', { sessionId, server, command: config.command, error: err.message });
    closeEntry(entry, `本机进程启动失败: ${err.message}`);
  });

  return entry;
}

/** 一行一条 JSON-RPC 消息的 Transport:进程内 facade 与纯壳之间的接头。 */
class LineTransport implements Transport {
  onmessage?: Transport['onmessage'];
  onerror?: Transport['onerror'];
  onclose?: Transport['onclose'];
  constructor(private readonly emit: (line: string) => void) {}
  async start(): Promise<void> {}
  async send(message: JSONRPCMessage): Promise<void> {
    // JSON.stringify 不产出裸换行,一条消息恰好一行。
    this.emit(JSON.stringify(message));
  }
  async close(): Promise<void> {
    this.onclose?.();
  }
  receive(line: string): void {
    let message: JSONRPCMessage;
    try {
      message = JSONRPCMessageSchema.parse(JSON.parse(line));
    } catch (err) {
      this.onerror?.(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    this.onmessage?.(message);
  }
}

/** 进程内条目:另一端是 MCP Apps Host 的 facade,由它按登记的配置连接本机 MCP。 */
function appEntry(server: string, context: McpProviderContext): StreamEntry | null {
  if (!readAppServer(server)) return null;
  const entry: StreamEntry = {
    write: () => {},
    kill: () => {},
    pending: [],
    waiter: null,
    closed: false,
    closeReason: '',
  };
  const transport = new LineTransport((line) => {
    if (entry.closed) return;
    if (entry.waiter) resolveWaiter(entry, line);
    else entry.pending.push(line);
  });
  let facade: McpServer;
  try {
    facade = createAppServerProxy(() => {
      const config = readAppServer(server);
      if (!config) throw new Error('MCP_APP_SERVER_CHANGED');
      return config;
    }, context);
  } catch (err) {
    log.warn('custom remote mcp facade unavailable', {
      sessionId: context.sessionId,
      server,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
  // connect 在第一个 await 之前就装好 onmessage,随后到达的 push 不会丢。
  void facade.connect(transport).catch((err: unknown) => {
    closeEntry(entry, `MCP 连接失败: ${err instanceof Error ? err.message : String(err)}`);
  });
  entry.write = (line) => transport.receive(line);
  entry.kill = () => {
    closeEntry(entry, 'session closed');
    void facade.close().catch(() => {});
  };
  return entry;
}

/**
 * 会话身份。只在走进程内 facade 时用到:facade 按 sessionId 把卡片写进这个会话的
 * 聊天记录。引擎由调用方(awb-cc / codex-cc)如实给出,不在这里补默认。
 */
export interface DesktopMcpStreamIdentity {
  agentKind: AgentKind;
  workingDir: string;
}

/** 取(或建)一个会话+server 对应的条目。找不到配置时返回 null。 */
function ensureEntry(
  sessionId: string,
  server: string,
  identity: DesktopMcpStreamIdentity,
): StreamEntry | null {
  const key = entryKey(sessionId, server);
  const existing = entries.get(key);
  if (existing) return existing;
  const config = resolveStdioConfig(server);
  if (!config) return null;
  const entry =
    appEntry(server, { ...identity, sessionId }) ?? spawnEntry(sessionId, server, config);
  entries.set(key, entry);
  return entry;
}

function failure(errorCode: Extract<McpStreamResult, { ok: false }>['errorCode'], message: string): McpStreamResult {
  return { ok: false, errorCode, message };
}

/**
 * 处理一次来自节点的字节隧道请求(push 或 pull)。
 *
 * push:把纯壳转来的一行写进真实子进程的 stdin。
 * pull:有缓冲行就立即返回;没有就挂起等下一行,直到超时(超时不是错误,
 * 只是"这一轮没等到",调用方——纯壳——会立刻重新 pull)。
 */
export async function handleDesktopMcpStream(
  params: McpStreamParams,
  identity: DesktopMcpStreamIdentity,
  opts: { pullWaitMs?: number } = {},
): Promise<McpStreamResult> {
  const { sessionId, server, op } = params;
  const entry = ensureEntry(sessionId, server, identity);
  if (!entry) {
    return failure('HOST_NOT_READY', `本机未配置名为 "${server}" 的 MCP,或已被删除。`);
  }
  if (entry.closed) {
    return failure('STREAM_CLOSED', entry.closeReason);
  }

  if (op === 'push') {
    if (typeof params.line !== 'string') {
      return failure('CALL_FAILED', 'push 请求缺少 line');
    }
    try {
      entry.write(params.line);
    } catch (err) {
      return failure('CALL_FAILED', err instanceof Error ? err.message : String(err));
    }
    return { ok: true, op: 'push' };
  }

  // op === 'pull'
  if (entry.pending.length > 0) {
    return { ok: true, op: 'pull', line: entry.pending.shift() ?? null };
  }
  const pullWaitMs = opts.pullWaitMs ?? PULL_WAIT_MS;
  const line = await new Promise<string | null>((resolve) => {
    entry.waiter = { resolve };
    const timer = setTimeout(() => {
      if (entry.waiter?.resolve === resolve) {
        entry.waiter = null;
        resolve(null);
      }
    }, pullWaitMs);
    // 定时器不该独自撑着进程不退出(桌面主进程本来就有别的活要干)。
    if (typeof timer.unref === 'function') timer.unref();
  });
  if (entry.closed) {
    return failure('STREAM_CLOSED', entry.closeReason);
  }
  return { ok: true, op: 'pull', line };
}

/** 会话结束时收掉这个 session 名下所有真实子进程,不留孤儿。 */
export function disposeCustomMcpStreamSession(sessionId: string): void {
  const prefix = `${sessionId}::`;
  for (const [key, entry] of entries) {
    if (!key.startsWith(prefix)) continue;
    entries.delete(key);
    try {
      entry.kill();
    } catch {
      /* best effort */
    }
  }
}
