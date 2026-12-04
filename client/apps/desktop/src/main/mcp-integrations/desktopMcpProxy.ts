/**
 * desktopMcpProxy — 把 AWB 会话的能力型 MCP 调用落回桌面本机执行。
 *
 * 背景:AWB 会话的 Claude 跑在 Server 节点上,而浏览器、登录态、屏幕、鼠标都在
 * 用户这台电脑上。节点侧的 bundle 是个纯壳(见
 * packages/maker-kwork-mcp-proxy),tools/list 与 tools/call 经 cc-mgr daemon
 * reverse-RPC 回到这里,由桌面进程内的同名 MCP server 真正执行。
 *
 * 工具面只有一个事实源:直接复用 mcp-providers 里那份 **已被 plugin gate 包装**
 * 的 provider,而不是另写一份 schema。因此本机会话与 AWB 会话看到的工具、描述、
 * 参数校验逐字相同,recipe 目录也不必往节点上搬。
 *
 * 五项可选工具的供给清单在会话启动时冻结；调用只允许该会话已获供给的工具。
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { LiziMcpProvider, LiziMcpSessionContext } from '@cindy/mcps';
import {
  KWORK_BROWSER_MCP_SERVER,
  KWORK_COMPUTER_MCP_SERVER,
  KWORK_DOCS_MCP_SERVER,
  KWORK_HELPER_MCP_SERVER,
  KWORK_HOST_MCP_SERVER,
  KWORK_MCP_MANAGEMENT_MCP_SERVER,
  KWORK_MEMORY_MCP_SERVER,
  KWORK_SCHEDULER_MCP_SERVER,
  MCP_PROXY_CALL_TOOL_TIMEOUT_MS,
  MCP_PROXY_LIST_TOOLS_TIMEOUT_MS,
  ORCA_CONTROL_MCP_SERVER,
  ORCA_WORKER_BRIDGE_MCP_SERVER,
  type McpProxyParams,
  type McpProxyResult,
} from '@cindy/maker-cc-manager';

import { readSessionOrcaVendorOptions } from '../localDb/orcaTeamStore.js';
import { createLogger } from '../logger.js';

const log = createLogger('mcp/desktopMcpProxy');

/**
 * 允许被节点透传调用的 server 名单。白名单而不是黑名单:名单外的 server
 * (协同、意识总机)要么已有自己的远端通道,要么根本不该由节点驱动。
 *
 * kwork_memory 在这里只为 session_search:AWB 会话的记忆读写由节点上的记忆
 * bundle 自己做, 但聊天记录只在桌面本机的 SQLite 里, 那个 bundle 搜的时候回连到
 * 这里。
 */
const ORCA_MCP_SERVERS: ReadonlySet<string> = new Set([ORCA_CONTROL_MCP_SERVER, ORCA_WORKER_BRIDGE_MCP_SERVER]);
const SESSION_SCOPED_SERVERS: ReadonlySet<string> = new Set([
  KWORK_BROWSER_MCP_SERVER, KWORK_DOCS_MCP_SERVER, KWORK_HOST_MCP_SERVER,
  ...ORCA_MCP_SERVERS,
]);
const sessionServers = new Map<string, ReadonlySet<string>>();

export function setDesktopMcpProxySessionServers(sessionId: string, servers: readonly string[]): void {
  sessionServers.set(sessionId, new Set(servers));
}

/** undefined 表示尚无远端运行实例，本地会话继续使用自己的项目策略。 */
export function desktopMcpProxySessionHasServer(sessionId: string, server: string): boolean | undefined {
  return sessionServers.get(sessionId)?.has(server);
}

const PROXYABLE_SERVERS: ReadonlySet<string> = new Set([
  KWORK_BROWSER_MCP_SERVER,
  KWORK_COMPUTER_MCP_SERVER,
  KWORK_HOST_MCP_SERVER,
  KWORK_MEMORY_MCP_SERVER,
  KWORK_SCHEDULER_MCP_SERVER,
  KWORK_HELPER_MCP_SERVER,
  KWORK_DOCS_MCP_SERVER,
  KWORK_MCP_MANAGEMENT_MCP_SERVER,
  ORCA_CONTROL_MCP_SERVER,
  ORCA_WORKER_BRIDGE_MCP_SERVER,
]);

/**
 * 用户自定义、本机命令(stdio)类型的 MCP id —— 由 maker-host 在装配自定义 MCP
 * 注册表时注入(见 custom-mcp-registry),默认空集。这是这道闸门真正的安全
 * 边界:节点侧的名字校验只看格式(见 maker-cc-manager 的
 * isProxyableMcpServerName),真正"这个名字对应的 MCP 是不是真的存在、允许
 * 被节点触发"由这里现查真实注册表决定 —— 节点上的请求不可信,不能只凭名字
 * 形状放行。
 */
const EMPTY_SERVER_ID_SET: ReadonlySet<string> = new Set();
let extraProxyableServerIds: () => ReadonlySet<string> = () => EMPTY_SERVER_ID_SET;

/**
 * 由 maker-host 在自定义 MCP 增删改后注册 —— 与 setDesktopMcpProxyProviderResolver
 * 同一种接线方式(注入而不是本模块反向 import custom-mcp-store)。未注册时
 * 视为没有任何自定义本机 MCP,不影响内置 7 个能力的现有行为。
 */
export function setProxyableCustomMcpIds(getter: () => ReadonlySet<string>): void {
  extraProxyableServerIds = getter;
}

function isProxyableServer(server: string): boolean {
  return PROXYABLE_SERVERS.has(server) || extraProxyableServerIds().has(server);
}

/** 能力被关时给模型的话术。按 server 分开写 —— 用户要去点的开关不是同一个。 */
const DISABLED_HINTS: Record<string, string> = {
  [KWORK_BROWSER_MCP_SERVER]:
    '本会话未提供浏览器工具。在设置 → 工具中开启后，新建或重启会话才能使用。不要重试。',
  [KWORK_COMPUTER_MCP_SERVER]:
    '用户当前关闭了电脑自动化(设置 →「自动操作」→「自动操作电脑」)。这项默认就是关的,需要用户手动打开并授权。请如实转告用户,不要重试。',
  [KWORK_HOST_MCP_SERVER]:
    '本会话未提供本机命令执行工具。在设置 → 工具中开启后，新建或重启会话才能使用。不要重试。',
  [KWORK_MEMORY_MCP_SERVER]:
    '用户当前关闭了 Kwork 记忆(设置 →「个性化」→「记忆」)。请如实转告用户,不要重试。',
  // scheduler / xdt_helper 是 essential plugin(见 plugins/types.ts),用户没有
  // 关它们的开关 —— 这两条正常打不到,只在 registry 异常时兜底。所以不能写成
  // 「用户关掉了,去设置里打开」,那会把用户支去找一个不存在的按钮。
  [KWORK_SCHEDULER_MCP_SERVER]:
    '自动化任务能力当前不可用(桌面端未就绪)。请如实转告用户,不要重试。',
  [KWORK_HELPER_MCP_SERVER]:
    '会话查询能力当前不可用(桌面端未就绪)。请如实转告用户,不要重试。',
  [KWORK_DOCS_MCP_SERVER]:
    '本会话未提供文档工坊。在设置 → 工具中开启后，新建或重启会话才能使用。不要重试。',
  // 自定义 MCP 管理跟 scheduler / xdt_helper 一样是 essential(这套 CRUD 本来就没有
  // 独立开关,配了就生效),用户没有关它的开关 —— 这条正常打不到,只在 registry
  // 异常时兜底,同样不能写成「去设置里打开」。
  [ORCA_CONTROL_MCP_SERVER]:
    '本会话未提供协同模式。在设置 → 工具中开启后，新建或重启会话才能使用。不要重试。',
  [ORCA_WORKER_BRIDGE_MCP_SERVER]:
    '本会话未提供协同模式。在设置 → 工具中开启后，新建或重启会话才能使用。不要重试。',
  [KWORK_MCP_MANAGEMENT_MCP_SERVER]:
    '自定义 MCP 管理能力当前不可用(桌面端未就绪)。请如实转告用户,不要重试。',
};

/**
 * 协同的启动供给闸门。provider 层为本机会话保工具面稳定(keepOrcaProviderStable),
 * isEnabled 恒真,不反映开关;启动供给以这里为准,只读用户级开关
 * (awb:// 工作目录不在本机 fs 上,项目级配置无从读起)。未注册时视为关。
 */
let isCollabEnabled: () => boolean = () => false;

export function setDesktopMcpProxyCollabGate(gate: () => boolean): void {
  isCollabEnabled = gate;
}

function isServerGateOpen(provider: LiziMcpProvider, server: string, ctx: LiziMcpSessionContext): boolean {
  if (ORCA_MCP_SERVERS.has(server) && !isCollabEnabled()) return false;
  return provider.isEnabled?.(ctx) ?? true;
}

export type McpProxyProviderResolver = (name: string) => LiziMcpProvider | undefined;

let resolveProvider: McpProxyProviderResolver = () => undefined;

/**
 * 由 maker-host 在装配 mcpProviders 时注册 —— 那份数组才带着 plugin gate 包装,
 * 本模块不重新构造 provider。未注册时所有透传按 HOST_NOT_READY 拒绝。
 */
export function setDesktopMcpProxyProviderResolver(resolver: McpProxyProviderResolver): void {
  resolveProvider = resolver;
}

/**
 * 会话建立前的闸门查询:能力关着就整个不注入 bundle —— 让模型看见一个只会
 * 回 CAPABILITY_DISABLED 的工具面, 不如让它整个不存在。
 */
export function isDesktopMcpProxyEnabled(
  server: string,
  opts: DesktopMcpSessionIdentity & { sessionId: string },
): boolean {
  if (!isProxyableServer(server)) return false;
  const provider = resolveProvider(server);
  if (!provider) return false;
  return isServerGateOpen(provider, server, buildSessionContext(opts.sessionId, opts));
}

interface ProxyEntry {
  client: Client;
  /** server 实例经 getSessionContext 读的就是它;协同身份每次调用前就地刷新。 */
  ctx: LiziMcpSessionContext;
  dispose: () => Promise<void>;
}

/**
 * key = `${sessionId}::${server}::${根代理与否}`。会话结束时按 sessionId 前缀清理。
 * 调用者类别进 key:实例的 ctx 在第一次调用时定下,codex 根 thread 与子代理 thread
 * 同属一个会话,共用一个实例会把前一次调用的身份借给后一次。
 */
const entries = new Map<string, Promise<ProxyEntry>>();

function entryKey(ctx: LiziMcpSessionContext, server: string): string {
  return `${ctx.sessionId ?? ''}::${server}::${ctx.mcpCallerAttested ? 'root' : 'unattested'}`;
}

/**
 * 会话身份。两个字段都必须是**引擎侧那条会话自己的值**,不能在这里编。
 *
 * `remoteHostId` 尤其要紧:按 workdir 分区的工具(kwork_memory)经
 * `buildMemoryScopeKey(workingDir, remoteHostId)` 定位 store,而 agent 启动注入
 * rules + MEMORY.md 索引时用的是同一个函数、同一对入参
 * (claude-code/index.ts、codex/index.ts 的 memoryScopeKey)。这里压成 'awb' 会让
 * SSH 项目两边算出不同的 key —— 目录名对完整 key 取 sha256(memory/storage.ts),
 * 于是模型开场读到的记忆和它写进去的记忆落在两个库里,全程无报错。
 *
 * 所以传下来的必须是引擎的裸 `opts.remoteHostId`,**不要**在中途 `?? 'awb'`:
 * `awb://` 工作目录在 remoteHostId 缺省时 isAwbBackedSession 同样成立,补一个
 * 默认值就会和提示词侧再次分叉。
 */
export interface DesktopMcpSessionIdentity {
  workingDir: string;
  /** 'claude-code' | 'codex' | 'pi' —— 会话真实引擎,provider 闸门按它分流。 */
  agentKind: string;
  /** AWB 项目是 'awb';SSH 项目是 ssh host id;引擎未带时是 undefined。 */
  remoteHostId: string | undefined;
  /** 引擎侧当前 Maker Session 实例代号;按实例认人的工具(异步提问)要用它。 */
  sessionInstanceId?: string;
  /**
   * 调用方已在派发前把只限根代理的工具挡在子代理之外(Claude 由 cc-mgr 的
   * root-only toolGuards 执行)。只有能给出这个保证的引擎才置位。
   */
  rootCallerAttested?: boolean;
}

function buildSessionContext(
  sessionId: string,
  identity: DesktopMcpSessionIdentity,
): LiziMcpSessionContext {
  const ctx: LiziMcpSessionContext = {
    agentKind: identity.agentKind,
    workingDir: identity.workingDir,
    sessionId,
    remoteHostId: identity.remoteHostId,
    ...(identity.sessionInstanceId ? { sessionInstanceId: identity.sessionInstanceId } : {}),
    ...(identity.rootCallerAttested ? { mcpCallerKind: 'root' as const, mcpCallerAttested: true } : {}),
  };
  // 本机 in-process 路径的语义:accessor 返回的就是闭包绑定的这一个 ctx。
  ctx.getSessionContext = () => ctx;
  return ctx;
}

function failure(
  errorCode: Extract<McpProxyResult, { ok: false }>['errorCode'],
  message: string,
): McpProxyResult {
  return { ok: false, errorCode, message };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 取(或建)一个连到桌面进程内 MCP server 的内存客户端。
 *
 * 每个 (session, server) 一份实例:provider 的 toClaudeSdkConfig 会把 sessionId
 * 绑进 runtime 请求(浏览器 backend 靠它决定把标签页开在哪个会话名下),不能跨
 * 会话复用。
 */
async function ensureEntry(
  provider: LiziMcpProvider,
  ctx: LiziMcpSessionContext,
  server: string,
): Promise<ProxyEntry> {
  const key = entryKey(ctx, server);
  const existing = entries.get(key);
  if (existing) return existing;

  const created = (async (): Promise<ProxyEntry> => {
    const config = provider.toClaudeSdkConfig(ctx) as { instance?: unknown } | null;
    const instance = config?.instance as
      | { connect: (transport: unknown) => Promise<void>; close?: () => Promise<void> }
      | undefined;
    if (!instance || typeof instance.connect !== 'function') {
      throw new Error(`provider ${server} returned no sdk instance`);
    }
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await instance.connect(serverTransport);
    const client = new Client(
      { name: 'kwork-desktop-mcp-proxy', version: '1.0.0' },
      { capabilities: {} },
    );
    await client.connect(clientTransport);
    return {
      client,
      ctx,
      dispose: async () => {
        try {
          await client.close();
        } catch {
          /* best effort */
        }
        try {
          await instance.close?.();
        } catch {
          /* best effort */
        }
      },
    };
  })();

  entries.set(key, created);
  created.catch(() => {
    // 建失败不留坏缓存,下次调用重试。
    entries.delete(key);
  });
  return created;
}

/**
 * 处理一次来自节点的透传请求。
 *
 * workingDir 由调用方(awb-cc)给出 —— plugin gate 的项目层判定要用它,节点侧
 * 的 bundle 不知道桌面的 awb:// 工作目录。
 */
export async function handleDesktopMcpProxy(
  params: McpProxyParams,
  opts: DesktopMcpSessionIdentity & { listToolsTimeoutMs?: number },
): Promise<McpProxyResult> {
  const { sessionId, server, op } = params;
  const started = Date.now();
  const listToolsTimeoutMs = opts.listToolsTimeoutMs ?? MCP_PROXY_LIST_TOOLS_TIMEOUT_MS;
  if (!isProxyableServer(server)) {
    return failure('HOST_NOT_READY', `server not proxyable: ${server}`);
  }
  const provider = resolveProvider(server);
  if (!provider) {
    return failure('HOST_NOT_READY', `desktop provider not registered: ${server}`);
  }
  const ctx = buildSessionContext(sessionId, opts);
  const enabled = SESSION_SCOPED_SERVERS.has(server)
    ? desktopMcpProxySessionHasServer(sessionId, server) === true
    : isServerGateOpen(provider, server, ctx);
  if (!enabled) {
    return failure(
      'CAPABILITY_DISABLED',
      DISABLED_HINTS[server] ?? `用户当前关闭了这项能力(${server})。请如实转告用户,不要重试。`,
    );
  }

  let entry: ProxyEntry;
  const pending = ensureEntry(provider, ctx, server);
  try {
    entry = await withTimeout(
      pending,
      listToolsTimeoutMs,
      `mcp proxy ${server} connect`,
    );
  } catch (err) {
    const key = entryKey(ctx, server);
    if (entries.get(key) === pending) entries.delete(key);
    void pending
      .then((late) => late.dispose())
      .catch(() => {
        /* 超时后才连上的实例不能留着 */
      });
    const message = err instanceof Error ? err.message : String(err);
    const ms = Date.now() - started;
    log.warn('proxy entry setup failed', { server, sessionId, op, ms, message });
    return failure('HOST_NOT_READY', message);
  }

  // 协同身份随 start_team / 建 Worker 变化,会话起点拍下的快照会过期:每次现读库。
  if (ORCA_MCP_SERVERS.has(server)) {
    entry.ctx.vendorOptions = await readSessionOrcaVendorOptions(sessionId);
  }

  try {
    if (op === 'listTools') {
      const remaining = listToolsTimeoutMs - (Date.now() - started);
      if (remaining <= 0) {
        log.warn('mcp proxy timed out', { server, sessionId, op, ms: Date.now() - started });
        return failure('HOST_NOT_READY', `mcp proxy ${server} listTools timed out after ${listToolsTimeoutMs}ms`);
      }
      const payload = await withTimeout(
        entry.client.listTools(),
        remaining,
        `mcp proxy ${server} listTools`,
      );
      log.debug('mcp proxy ok', { server, sessionId, op, ms: Date.now() - started });
      return { ok: true, payload };
    }
    const callParams = (params.params ?? {}) as { name: string; arguments?: unknown };
    // SDK 客户端默认只等 60s;不显式给,host_exec / host_upload 这类长调用
    // 会在桌面这一层先被切断。与 daemon 的回连超时同值,工具自己的上限更短。
    const payload = await entry.client.callTool(
      {
        name: callParams.name,
        arguments: (callParams.arguments ?? {}) as Record<string, unknown>,
      },
      undefined,
      { timeout: MCP_PROXY_CALL_TOOL_TIMEOUT_MS },
    );
    log.info('mcp proxy ok', { server, sessionId, op, tool: callParams.name, ms: Date.now() - started });
    return { ok: true, payload };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const ms = Date.now() - started;
    log.warn('proxy call failed', { server, sessionId, op, ms, message });
    return failure(message.includes('timed out after') ? 'HOST_NOT_READY' : 'CALL_FAILED', message);
  }
}

/** 会话结束时关掉它的内存客户端与 server 实例(浏览器标签页归属随之释放)。 */
export function disposeDesktopMcpProxySession(sessionId: string): void {
  sessionServers.delete(sessionId);
  const prefix = `${sessionId}::`;
  for (const [key, pending] of [...entries.entries()]) {
    if (!key.startsWith(prefix)) continue;
    entries.delete(key);
    void pending
      .then((entry) => entry.dispose())
      .catch(() => {
        /* 建失败的条目本来就没有资源要收 */
      });
  }
}
