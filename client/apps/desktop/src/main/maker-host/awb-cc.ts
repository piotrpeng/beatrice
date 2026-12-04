/**
 * AWB variant of the maker-host `remoteCcQueryFactory`.
 *
 * SSH remote sessions open the cc-mgr daemon over SSH (`nc -U`). AWB sessions
 * (remoteHostId='awb') reach the SAME daemon over the AWB Server `/cc-mgr`
 * WebSocket bridge (Phase 1), so the original Claude Agent SDK interaction
 * semantics (AskUserQuestion / ExitPlanMode / permission via canUseTool →
 * approval/request reverse-RPC) apply unchanged.
 *
 * Differences from the SSH path:
 *   - transport: WebSocket bridge (not SSH exec)
 *   - cwd: AWB workspace `awb://<name>` → Server-side real path (workspace_get)
 *   - claude binary: resolved on the AWB Server, not probed over SSH
 *   - env: gateway config lives on the AWB Server (daemon spawned with
 *     `--no-strip-env`); the desktop never holds the gateway key, so we do NOT
 *     merge a desktop-built auth env — we pass the minimal env maker-core
 *     computed (model / permission selections) and let the daemon inherit the
 *     Server container's ANTHROPIC_*.
 */

import {
  KWORK_BROWSER_MCP_SERVER,
  KWORK_COMPUTER_MCP_SERVER,
  KWORK_DOCS_MCP_SERVER,
  KWORK_HELPER_BUNDLE_PATH,
  KWORK_HELPER_MCP_SERVER,
  KWORK_ISSUE_MCP_SERVER,
  KWORK_HOST_MCP_SERVER,
  KWORK_MCP_MANAGEMENT_MCP_SERVER,
  KWORK_MEMORY_BUNDLE_PATH,
  KWORK_MEMORY_MCP_SERVER,
  KWORK_PROXY_BUNDLE_PATH,
  KWORK_SCHEDULER_MCP_SERVER,
  ORCA_CONTROL_MCP_SERVER,
  ORCA_WORKER_BRIDGE_MCP_SERVER,
  type ApprovalRequestParams,
  type ApprovalRequestResult,
  type IssueSubmitParams,
  type IssueSubmitResult,
  type McpProxyParams,
  type McpProxyResult,
  type OAuthRefreshParams,
  type OAuthRefreshResult,
  type QueryStartParams,
} from '@cindy/maker-cc-manager';

import { ensureAwbServerSession } from '../awb/chatTransport.js';

import { resolveMemoryScopeKey } from '@cindy/maker-core';

import { createLogger } from '../logger.js';
import { createPluginRegistry } from './plugins/index.js';
import { openAwbCcManagerSession } from '../awb/ccBridge.js';
import { AwbHttpClient, AwbHttpError } from '../awb/httpClient.js';
import { createAwbNodeClient } from '../awb/controlPlane.js';
import { recordAwbModelCatalog } from '../awb/modelCatalogSnapshot.js';
import { resolveDaemonModelWindow } from './awb-model-window.js';
import { readAwbCcAppliedModel, writeAwbCcAppliedModel } from './awb-cc-applied-model.js';
import { readAwbCcMcpServers, writeAwbCcMcpServers } from './awb-cc-mcp-servers.js';
import { wasAwbCcSoloTeamMounted, writeAwbCcSoloTeamMounted } from './awb-cc-solo-team-mounted.js';
import {
  KWORK_TEAM_MCP_COMMAND,
  KWORK_TEAM_MCP_SERVER,
  attachSoloTeamTools,
  kworkTeamMcpArgs,
} from '../awb/soloTeam.js';
import {
  KWORK_IMAGE_MCP_COMMAND,
  KWORK_IMAGE_MCP_SERVER,
  attachImageTool,
} from '../awb/imageTool.js';
import {
  parseSshProjectWorkingDir,
  reconstructSshProjectWorkingDir,
  sshScratchWorkspaceName,
} from '../../shared/awbProfile.js';
import { awbListPlugins, parseAwbWorkdir, parseAwbWorkdirParts } from '../awb/fsBridge.js';
import { readAwbCredentialsGeneration, readAwbSessionCredentials } from '../awb/store.js';
import {
  disposeDesktopMcpProxySession,
  handleDesktopMcpProxy,
  isDesktopMcpProxyEnabled,
  setDesktopMcpProxySessionServers,
} from '../mcp-integrations/desktopMcpProxy.js';
import {
  disposeCustomMcpStreamSession,
  handleDesktopMcpStream,
} from '../mcp-integrations/customMcpStream.js';

const log = createLogger('maker-host/awb-cc');

/**
 * Fallback claude shim path on the AWB Server container. The Docker image
 * installs the native Claude Code binary via npm → `/usr/bin/claude` (symlink
 * to the ELF in the npm global prefix), NOT `/usr/local/bin/claude`.
 */
const DEFAULT_CLAUDE_BIN = '/usr/bin/claude';

/**
 * kwork_ssh MCP: per-operator SSH tool (stdio). The bundle lives on the
 * AWB execution node at /opt/awb/cc-mgr/kwork-ssh.cjs (ro-bound into the
 * sandbox). It runs as the operator child, so HOME is the operator's home and
 * it reads only that user's $HOME/.ssh. `node` is the cc-mgr node (on PATH in
 * the sandbox).
 */
// 下面这组 bundle 路径常量导出给 codex-cc.ts 复用(契约 §11:MCP 供给投递机制对两个
// 引擎完全共用,路径统一在 /opt/awb/cc-mgr/) —— 不要在 codex-cc.ts 里重抄一份字面量。
export const KWORK_SSH_MCP_SERVER = 'kwork_ssh';
export const KWORK_SSH_BUNDLE_PATH = '/opt/awb/cc-mgr/kwork-ssh.cjs';
export const KWORK_SSH_NODE_BIN = 'node';
export const SSH_TOOL_DISABLED_NOTE =
  '用户已在设置 → 工具关闭「SSH 远程命令」，当前无法操作远程项目文件。需要操作时请告知用户开启开关并新建或重启会话。\n';

/**
 * kwork_memory MCP: 与 kwork_ssh 同样在节点上以 operator 身份干活, 记忆就存在
 * 那个 operator 的 `state/maker-memory/` 里, 不回连桌面 —— 桌面关着也能读写。
 * 只有 session_search 搜桌面本机的聊天记录, daemon 认出这个 bundle 会给它补回连坐标。
 * `--scope` 是提示词侧拼 MEMORY.md 索引时用的同一个分区键;`--no-warnings` 压掉
 * node:sqlite 的实验特性提示。
 */
export function kworkMemoryMcpArgs(scopeKey: string): string[] {
  return ['--no-warnings', KWORK_MEMORY_BUNDLE_PATH, '--scope', scopeKey];
}

/**
 * kwork_issue MCP bundle:与 kwork_ssh 同侧投递(镜像内 /opt/awb/cc-mgr/)。
 * server 名从 @cindy/maker-cc-manager 取 —— daemon 按同一个常量给它注入回连坐标,
 * 两边必须同名。
 */
export const KWORK_HELPER_NODE_BIN = 'node';

/**
 * 桌面能力型 MCP 的透传 bundle:同样投在 /opt/awb/cc-mgr/,但它比 helper 更彻底
 * —— 连工具面都不知道,tools/list 与 tools/call 原样转回桌面执行(浏览器、登录态、
 * 屏幕、鼠标都在用户那台电脑上)。同一份 bundle 按 `--server` 决定代理谁,
 * server 名与本机会话逐字相同,工具全名因此不变。
 *
 * 路径常量(KWORK_HELPER_BUNDLE_PATH / KWORK_PROXY_BUNDLE_PATH,从
 * @cindy/maker-cc-manager 导入并在此重新导出给 codex-cc.ts 用)不在本文件定义
 * —— daemon 侧的 withHelperCallbackEnv 按同一个路径判定"是不是回连型调用",
 * 两处一旦漂了会导致该 bundle 拿不到回连坐标、静默 exit(1),所以唯一事实源在
 * maker-cc-manager。
 */
export { KWORK_HELPER_BUNDLE_PATH, KWORK_PROXY_BUNDLE_PATH };
export const KWORK_PROXY_NODE_BIN = 'node';

/** 可透传回桌面的能力。加新能力时这里和协议的 CALLBACK_MCP_SERVERS 一起改。 */
export const PROXIED_DESKTOP_CAPABILITIES: readonly string[] = [
  KWORK_BROWSER_MCP_SERVER,
  KWORK_COMPUTER_MCP_SERVER,
  KWORK_HOST_MCP_SERVER,
  KWORK_SCHEDULER_MCP_SERVER,
  KWORK_HELPER_MCP_SERVER,
  KWORK_DOCS_MCP_SERVER,
  KWORK_MCP_MANAGEMENT_MCP_SERVER,
  ORCA_CONTROL_MCP_SERVER,
  ORCA_WORKER_BRIDGE_MCP_SERVER,
];

let getAwbCustomStdioMcpIds: () => readonly string[] = () => [];

/**
 * 由 maker-host 注册 —— 当前 stdio 类型的自定义 MCP id 列表(从已刷新的
 * CustomMcpProvider 数组按 transport 筛出来,和 setDesktopMcpProxyProviderResolver
 * 同一个数据源、同一种接线方式)。这些 id 的 mcpServers 条目要在下面被改写成
 * 回连型代理 bundle 调用,不能原样把用户填的本机命令交给执行节点——那边没有
 * 用户的 Blender、没有用户配的任何本机应用。
 */
export function setAwbCustomStdioMcpIds(getter: () => readonly string[]): void {
  getAwbCustomStdioMcpIds = getter;
}

/** codex-cc.ts 读同一份列表 —— 两个引擎必须看到完全相同的一组自定义本机 MCP。 */
export function listAwbCustomStdioMcpIds(): readonly string[] {
  return getAwbCustomStdioMcpIds();
}

/**
 * Exported for codex-cc.ts: codex's AWB glue needs the same `agent_capabilities`
 * / `workspace_get` RPC client, and awb-cc.ts is its one canonical home (avoid a
 * second copy of the "no session configured" error shape).
 */
export function requireAwbClient(): AwbHttpClient {
  const p = readAwbSessionCredentials();
  if (!p) throw new AwbHttpError('AWB session not configured', 'not_configured');
  return createAwbNodeClient();
}

/**
 * Point this session's ssh_* tools at its project's host and directory.
 *
 * Done here rather than at every session-creation entry point in the renderer:
 * this is the one place every AWB session passes through with both its id and
 * its workingDir in hand.
 */
async function bindSshSessionTarget(sessionId: string, cwd: string | undefined): Promise<void> {
  const target = parseSshProjectWorkingDir(cwd);
  if (!target) return;
  try {
    await requireAwbClient().rpc('ssh_target_set', {
      session_id: sessionId,
      host: target.host,
      cwd: target.dir,
    });
  } catch (err) {
    // The session still works; ssh_* tools just need an explicit host.
    log.warn('awb ssh target bind failed', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Tell Claude where an SSH project's files actually are. Returns null for
 * ordinary AWB sessions.
 */
function sshProjectNote(cwd: string | undefined, sshEnabled: boolean): string | null {
  const target = parseSshProjectWorkingDir(cwd);
  if (!target) return null;
  const { host, dir } = target;
  return (
    `本项目的文件在远程主机 ${host} 的 ${dir} 目录下，不在你的当前工作目录里。\n` +
    (sshEnabled
      ? '读写这些文件必须用 kwork_ssh 的 ssh_read / ssh_write / ssh_edit / ssh_list / ' +
        'ssh_glob / ssh_grep，命令用 ssh_exec；这些工具已经默认指向本项目的主机和目录。\n'
      : SSH_TOOL_DISABLED_NOTE) +
    '你自己的 Read / Write / Edit / Glob / Grep / Bash 作用在服务端的一个临时目录上，' +
    '对本项目文件无效 —— 用它们不会报错，但改不到任何东西。临时目录只适合放草稿和下载的文件。\n' +
    '用户在对话框里拖入或粘贴的附件会上传到这个临时目录的 uploads/ 下，' +
    '用你自己的 Read 按相对路径打开（不是 ssh_read，它们不在远程主机上）。'
  );
}

/** Append a note to whatever system prompt shape the caller passed. */
function appendToSystemPrompt(existing: unknown, note: string): unknown {
  if (typeof existing === 'string') return `${existing}\n\n${note}`;
  if (existing && typeof existing === 'object') {
    const preset = existing as { append?: unknown };
    return {
      ...preset,
      append: typeof preset.append === 'string' ? `${preset.append}\n\n${note}` : note,
    };
  }
  return { type: 'preset', preset: 'claude_code', append: note };
}

/**
 * 桌面口径工作目录 → Server 真实路径的记忆化。
 *
 * Claude 每会话只解析一次,codex 是**逐帧**解析(awb-codex-transport.ts 翻出站帧,
 * `params.config` 里每个工作目录 key 各一次),没有这层就是每帧阻塞若干条
 * `workspace_get`;`ssh://` 还要多一次 `workspace_list`/`workspace_create`。
 *
 * TTL 而不是显式失效:同一个工作区被多个会话共用,按会话清会误伤别的会话。
 * 工作区被删这类变化最多 stale 这么久,代价只是几条多余的 RPC。
 *
 * 换账号靠代际作废(gen)——不能靠 TTL 兜:同一桌面进程内登出 A、60 秒内登入 B,
 * B 打开一个 A 曾经打开过的同名工作区(如都有的 `default`)会直接命中 A 遗留的
 * 缓存,把 A 在 Server 上的真实绝对路径当成合法值发给 B 的新会话。写入条目时
 * 带上 `readAwbCredentialsGeneration()`,命中但 gen 已经不是当前代际时按未命中
 * 处理并删除该条目——awb:login / awb:logout 已经会 bump 代际,这里不用重复接线。
 */
const WORKSPACE_PATH_TTL_MS = 60_000;
const workspacePathCache = new Map<string, { path: string; at: number; gen: number }>();

function cachedWorkspacePath(key: string): string | undefined {
  const hit = workspacePathCache.get(key);
  if (!hit) return undefined;
  if (hit.gen !== readAwbCredentialsGeneration() || Date.now() - hit.at >= WORKSPACE_PATH_TTL_MS) {
    workspacePathCache.delete(key);
    return undefined;
  }
  return hit.path;
}

/**
 * 真正去问 Server。`fromServer=false` 表示走的是猜路径兜底 —— 调用方据此
 * 不写缓存,免得一次网络抖动被固化成整段时间里的错路径。
 */
async function lookupAwbWorkspacePath(
  cwd: string | undefined,
): Promise<{ path: string; fromServer: boolean }> {
  if (cwd?.startsWith('ssh://')) {
    const scratch = sshScratchWorkspaceName(cwd);
    const { awbEnsureWorkspaceNamed } = await import('../awb/fsBridge.js');
    await awbEnsureWorkspaceNamed(scratch, { createIfMissing: true });
    return lookupAwbWorkspacePath(`awb://${scratch}`);
  }
  const { workspace, rel } = parseAwbWorkdirParts(cwd || 'default');
  const withRel = (base: string): string => (rel ? `${base}/${rel}` : base);
  const c = requireAwbClient();
  try {
    // Server 端 workspace_get 的 name/id 两个 key 按同一套 name==key OR id==key
    // 查询,传 workspace 到 name 参数就够了。
    const got = await c.rpc<{ path?: string }>('workspace_get', { name: workspace });
    const p = got?.path;
    if (typeof p === 'string' && p.trim()) {
      return { path: withRel(p.trim().replace(/\/+$/, '')), fromServer: true };
    }
  } catch (err) {
    log.warn('awb workspace_get failed (falling back to workspace name as path)', {
      ws: workspace,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  // Best-effort fallback: daemon-side default workspace dir for this operator.
  // The daemon's SessionRegistry only uses cwd as the SDK workdir; a wrong but
  // existing dir is preferable to a hard failure when workspace_get is flaky.
  return { path: withRel(`/data/operators/awb/workspaces/${workspace}`), fromServer: false };
}

/**
 * Map `awb://<workspace>[/rel]` (desktop workingDir) → the Server-side real path
 * the cc-mgr daemon needs as the SDK `cwd`. A worktree session's workingDir is
 * `awb://<ws>/.kwork-worktrees/<name>` — the daemon must land inside that
 * worktree so agent edits stay isolated.
 *
 * Exported (engine-agnostic — 契约 §5): codex-cc.ts imports this exact function
 * instead of re-implementing `awb://` / `ssh://` → real-path resolution.
 */
export async function resolveAwbWorkspacePath(cwd: string | undefined): Promise<string> {
  const cacheKey = cwd || 'default';
  const cached = cachedWorkspacePath(cacheKey);
  if (cached !== undefined) return cached;
  const gen = readAwbCredentialsGeneration();
  const got = await lookupAwbWorkspacePath(cwd);
  // 只在代际没变时才写缓存:查询期间发生了登出/换号(gen 已经前进),这份结果
  // 是上一个账号的,写进去就是把它的真实路径喂给下一个账号的新代际。
  if (got.fromServer && gen === readAwbCredentialsGeneration()) {
    workspacePathCache.set(cacheKey, { path: got.path, at: Date.now(), gen });
  }
  return got.path;
}

/** Resolve the `claude` shim path on the AWB Server. */
async function resolveAwbClaudeBin(): Promise<string> {
  const c = requireAwbClient();
  try {
    const caps = await c.rpc<{ engine?: string; claude_bin?: string }>('agent_capabilities', {
      agent: 'claude-code',
    });
    if (typeof caps?.claude_bin === 'string' && caps.claude_bin.trim()) {
      return caps.claude_bin.trim();
    }
  } catch (err) {
    log.debug('awb agent_capabilities claude_bin lookup failed (using default)', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return DEFAULT_CLAUDE_BIN;
}

/**
 * AWB Server model_list is the authority for AWB sessions (bare ids like
 * `deepseek-v4-flash` with operator-configured 1M windows). Desktop maker
 * capabilities often only know `deepseek/deepseek-v4-flash`, so the remoteEnv
 * map from maker-core may miss the bare id Claude Code actually runs. Merge
 * Server windows under both bare and `[1m]` keys.
 */
async function resolveAwbModelContextWindowsJson(): Promise<string | undefined> {
  const c = requireAwbClient();
  try {
    const list = await c.rpc<{
      models?: Array<{ id?: unknown; context_window?: unknown; contextWindow?: unknown }>;
    }>('model_list', {});
    recordAwbModelCatalog(list);
    const entries: Record<string, number> = {};
    for (const m of list?.models ?? []) {
      const id = typeof m?.id === 'string' ? m.id.trim() : '';
      if (!id) continue;
      const raw = m.context_window ?? m.contextWindow;
      const window = typeof raw === 'number' ? raw : Number(raw);
      if (!Number.isFinite(window) || window <= 0) continue;
      const w = Math.floor(window);
      entries[id] = w;
      if (!id.endsWith('[1m]')) entries[`${id}[1m]`] = w;
    }
    return Object.keys(entries).length > 0 ? JSON.stringify(entries) : undefined;
  } catch (err) {
    log.debug('awb model_list context windows lookup failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/**
 * AWB Server is the plugin source of truth (operator HOME). Desktop never knows
 * the Server-side absolute paths, so ask Server for enabled plugin dirs and pass
 * them as SDK `plugins` (CLI `--plugin-dir`).
 */
async function resolveAwbSdkPlugins(): Promise<Array<{ type: 'local'; path: string }>> {
  try {
    const listed = await awbListPlugins('claude-code');
    return (Array.isArray(listed.plugins) ? listed.plugins : [])
      .filter((p) => p.enabled !== false && typeof p.path === 'string' && p.path.trim())
      .map((p) => ({ type: 'local' as const, path: p.path as string }));
  } catch (err) {
    log.warn('awb plugin_list failed (session starts without extra plugins)', {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

export async function openAwbCcQueryFactory(opts: {
  sessionId: string;
  /** 当前 Maker Session 实例代号;透传回桌面的 MCP 调用据此认准是哪个活跃实例。 */
  sessionInstanceId?: string;
  /**
   * maker-core 传下来的裸会话 remoteHostId(AWB 项目 'awb',SSH 项目是 ssh host
   * id,缺省时 undefined)。桌面能力 MCP 的 ctx 必须拿它原样构造 —— 它与提示词侧
   * buildMemoryScopeKey 的入参是同一个值,在这里补默认值会让记忆读写分叉。
   */
  remoteHostId: string | undefined;
  startParams: Record<string, unknown>;
  vendorOptions?: Record<string, unknown>;
  /**
   * per-session Maker Memory 开关 (maker-core startSession 归一后透传)。
   * 必须与 maker-core 的 prompt 注入 (rules + MEMORY.md index) 同源同值,
   * 否则模型被 rules 引导去调一个不存在的工具。缺省 false。
   */
  makerMemoryEnabled?: boolean;
  /**
   * maker-core 透传的**重建**标记 (rewind 三件套 / invalid-resume 自愈 /
   * cancelled-continuation):这次要一个全新的 daemon query, 不得 attach 到
   * 还活着的旧 session。缺省 = 首次 build, 保持 attach (app 重启后接回)。
   */
  forceFreshQuery?: boolean;
  onApprovalRequest?: (params: unknown) => Promise<unknown>;
  onOAuthRefresh?: (params: unknown) => Promise<unknown>;
}): Promise<unknown> {
  const { sessionId, startParams, onApprovalRequest, onOAuthRefresh } = opts;
  const rawCwd = typeof startParams.cwd === 'string' ? startParams.cwd : undefined;
  const cwd = reconstructSshProjectWorkingDir(rawCwd, undefined) ?? rawCwd;
  const [realCwd, claudeBin, awbWindowsJson, sdkPlugins] = await Promise.all([
    resolveAwbWorkspacePath(cwd),
    resolveAwbClaudeBin(),
    resolveAwbModelContextWindowsJson(),
    resolveAwbSdkPlugins(),
  ]);
  log.info('awb cc-mgr session open', {
    sessionId,
    realCwd,
    claudeBin,
    sdkPlugins: sdkPlugins.map((p) => p.path),
  });

  // startParams.env is built by maker-core in mode:'remote'. It carries both:
  //   - auth/endpoint fields (ANTHROPIC_*, CLAUDE_CODE_OAUTH_*) that belong to
  //     the DESKTOP (or a placeholder route) and must never reach the daemon —
  //     AWB gateway auth lives on the Server container (`--no-strip-env`).
  //   - non-auth host policy: XDT_MAKER_MODEL_CONTEXT_WINDOWS (maker-core's own
  //     catalog map), CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST, CLAUDE_CODE_DISABLE_CRON,
  //     DISABLE_TELEMETRY, subagent model default.
  // Keep the non-auth keys; drop only the sensitive auth/endpoint set.
  const SENSITIVE_ENV_KEYS = new Set([
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
    'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
    'CLAUDE_CODE_OAUTH_SCOPES',
    'CLAUDE_CODE_SUBSCRIPTION_TYPE',
    'CLAUDE_CODE_RATE_LIMIT_TIER',
    'ANTHROPIC_CUSTOM_HEADERS',
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_UNIX_SOCKET',
    'CLAUDE_CONFIG_DIR',
  ]);
  const MODEL_CONTEXT_WINDOWS_ENV = 'XDT_MAKER_MODEL_CONTEXT_WINDOWS';
  const incomingEnv =
    startParams.env && typeof startParams.env === 'object'
      ? (startParams.env as Record<string, unknown>)
      : {};
  const safeEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(incomingEnv)) {
    if (SENSITIVE_ENV_KEYS.has(key)) continue;
    if (typeof value === 'string') safeEnv[key] = value;
  }
  // Prefer AWB Server windows for bare gateway model ids (deepseek-v4-flash).
  // Merge on top of maker-core's map so desktop catalog ids remain available.
  let awbWindows: Record<string, number> = {};
  if (awbWindowsJson) {
    try {
      const base =
        typeof safeEnv[MODEL_CONTEXT_WINDOWS_ENV] === 'string'
          ? (JSON.parse(safeEnv[MODEL_CONTEXT_WINDOWS_ENV]) as Record<string, number>)
          : {};
      awbWindows = JSON.parse(awbWindowsJson) as Record<string, number>;
      safeEnv[MODEL_CONTEXT_WINDOWS_ENV] = JSON.stringify({ ...base, ...awbWindows });
    } catch {
      safeEnv[MODEL_CONTEXT_WINDOWS_ENV] = awbWindowsJson;
    }
  }

  const { model: modelForDaemon, maxContextTokens } = resolveDaemonModelWindow(
    typeof startParams.model === 'string' ? startParams.model : '',
    awbWindows,
  );
  if (maxContextTokens !== undefined) {
    safeEnv.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(maxContextTokens);
  }
  log.info('awb cc-mgr start env (non-auth)', {
    sessionId,
    keys: Object.keys(safeEnv).sort(),
    hasModelContextWindows: typeof safeEnv[MODEL_CONTEXT_WINDOWS_ENV] === 'string',
    awbWindowsMerged: Boolean(awbWindowsJson),
    maxContextTokens: safeEnv.CLAUDE_CODE_MAX_CONTEXT_TOKENS ?? null,
    model: modelForDaemon || null,
  });

  const incomingMcp =
    startParams.mcpServers && typeof startParams.mcpServers === 'object'
      ? { ...(startParams.mcpServers as Record<string, unknown>) }
      : {};
  // kwork_ssh MCP: per-operator SSH tool running as a stdio server on the
  // node. The user's SSH tool default controls injection for both AWB and SSH projects.
  // Approval for ssh_exec flows through the same cc-mgr reverse-RPC as other
  // MCP tools (canUseTool → onApprovalRequest).
  // --session lets the bundle read this session's bound SSH target, so
  // ssh_* tools can default their host / cwd instead of making the user
  // re-state the machine in every prompt.
  const sshEnabled = createPluginRegistry().isEnabled('ssh');
  if (sshEnabled) {
    incomingMcp[KWORK_SSH_MCP_SERVER] = {
      type: 'stdio',
      command: KWORK_SSH_NODE_BIN,
      args: [KWORK_SSH_BUNDLE_PATH, '--session', sessionId],
    };
  } else {
    delete incomingMcp[KWORK_SSH_MCP_SERVER];
  }
  log.info('awb kwork_ssh MCP injection decided', { sessionId, enabled: sshEnabled });
  // kwork_issue MCP: /issue 的 submit_feedback。与 kwork_ssh 一样是节点上
  // 的 stdio bundle,但它不在节点上干活 —— 工具被调用后原样转发回 cc-mgr daemon,
  // daemon 再 reverse-RPC 桌面弹确认卡。确认卡、脱敏、客户端版本/OS/界面语言只存
  // 在于桌面,节点执行不了。回连坐标(socket + sessionId)由 daemon 注入 env:只有
  // 它同时知道这两个值。
  incomingMcp[KWORK_ISSUE_MCP_SERVER] = {
    type: 'stdio',
    command: KWORK_HELPER_NODE_BIN,
    args: [KWORK_HELPER_BUNDLE_PATH],
  };
  log.info('awb kwork_issue MCP injected', {
    sessionId,
    server: KWORK_ISSUE_MCP_SERVER,
    command: KWORK_HELPER_NODE_BIN,
    args: [KWORK_HELPER_BUNDLE_PATH],
  });
  // kwork_memory:提示词侧按 maker-core 归一后的 makerMemoryEnabled 决定注不注
  // rules + MEMORY.md 索引, 工具面必须同源同值。
  if (opts.makerMemoryEnabled === true) {
    const memoryArgs = kworkMemoryMcpArgs(await resolveMemoryScopeKey(cwd ?? '', opts.remoteHostId));
    incomingMcp[KWORK_MEMORY_MCP_SERVER] = {
      type: 'stdio',
      command: KWORK_SSH_NODE_BIN,
      args: memoryArgs,
    };
    log.info('awb kwork_memory MCP injected', { sessionId, args: memoryArgs });
  }
  // kwork_team:Solo 会话以用户本人身份操作团队空间。开关关了时控制面不签令牌，
  // 整个不挂（没有团队空间也照挂）。条目静态（--session 现读令牌文件），令牌换新不用重起。
  const soloTeamMounted = await attachSoloTeamTools(sessionId);
  if (soloTeamMounted) {
    incomingMcp[KWORK_TEAM_MCP_SERVER] = {
      type: 'stdio',
      command: KWORK_TEAM_MCP_COMMAND,
      args: kworkTeamMcpArgs(sessionId),
    };
  }
  const imageToolArgs = await attachImageTool(sessionId);
  if (imageToolArgs) {
    incomingMcp[KWORK_IMAGE_MCP_SERVER] = {
      type: 'stdio',
      command: KWORK_IMAGE_MCP_COMMAND,
      args: imageToolArgs,
    };
  }
  // 桌面能力(浏览器/电脑/本机命令/Scheduler/Helper/文档工具/自定义 MCP 管理/协同):
  // 只在用户开着对应开关时注入。关着时整个不出现 —— 让模型看见一个只会回
  // CAPABILITY_DISABLED 的工具面毫无意义。电脑自动化默认就是关的,所以多数
  // 会话不会看到全部。
  const injectedCapabilities: string[] = [];
  for (const capability of PROXIED_DESKTOP_CAPABILITIES) {
    if (
      !isDesktopMcpProxyEnabled(capability, {
        sessionId,
        workingDir: cwd ?? '',
        agentKind: 'claude-code',
        remoteHostId: opts.remoteHostId,
      })
    ) {
      delete incomingMcp[capability];
      continue;
    }
    incomingMcp[capability] = {
      type: 'stdio',
      command: KWORK_PROXY_NODE_BIN,
      args: [KWORK_PROXY_BUNDLE_PATH, '--server', capability],
    };
    injectedCapabilities.push(capability);
  }
  log.info('awb desktop capability MCP injection decided', {
    sessionId,
    candidates: PROXIED_DESKTOP_CAPABILITIES,
    injected: injectedCapabilities,
    makerMemoryEnabled: opts.makerMemoryEnabled === true,
  });

  // 用户自定义的本机命令(stdio)类型 MCP:通用 provider 管线(buildMcpServers)
  // 已经把它们的原始配置(真实 command/args/env)写进了 incomingMcp——那条配置
  // 假设"运行在跟目标应用同一台机器上",原样交给执行节点会在容器里 spawn 一个
  // 连不到用户任何东西的空进程。这里按 id 覆写成回连型代理 bundle 调用,和内置
  // 能力走同一条通道,只是"配了就生效",不需要额外开关。远程(http/sse)MCP
  // 保持原配置,由 Server 上的引擎直连。
  for (const id of getAwbCustomStdioMcpIds()) {
    incomingMcp[id] = {
      type: 'stdio',
      command: KWORK_PROXY_NODE_BIN,
      args: [KWORK_PROXY_BUNDLE_PATH, '--server', id],
    };
  }

  const projectNote = sshProjectNote(cwd, sshEnabled);
  await bindSshSessionTarget(sessionId, cwd);
  const startParamsForDaemon: QueryStartParams = {
    ...(startParams as unknown as QueryStartParams),
    awbSessionId: await ensureAwbServerSession(sessionId, cwd, 'claude'),
    cwd: realCwd,
    env: safeEnv,
    ...(modelForDaemon ? { model: modelForDaemon } : {}),
    ...(Object.keys(incomingMcp).length > 0
      ? { mcpServers: incomingMcp as QueryStartParams['mcpServers'] }
      : {}),
    // SDK `plugins` (CLI --plugin-dir) — enabled plugins must be passed
    // explicitly; ~/.claude/plugins cache is not on the slash discovery chain.
    ...(sdkPlugins.length > 0
      ? {
          extraOptions: {
            ...((startParams as { extraOptions?: Record<string, unknown> }).extraOptions ?? {}),
            plugins: sdkPlugins,
          },
        }
      : {}),
  };

  // An SSH project's cwd is a scratch dir on the Server, not the project.
  // Without this note Claude reaches for Read/Edit, silently hits the empty
  // scratch dir, and reports success on a file it never touched.
  if (projectNote) {
    startParamsForDaemon.systemPrompt = appendToSystemPrompt(
      startParamsForDaemon.systemPrompt,
      projectNote,
    );
  }

  // daemon 上还活着的 query 是按启动时的模型跑的,attach 回去不会换模型。
  const appliedModel = modelForDaemon ? readAwbCcAppliedModel(sessionId) : null;
  const modelDrifted = appliedModel !== null && appliedModel !== modelForDaemon;
  if (modelDrifted) {
    log.info('awb cc-mgr: model changed since query start, forcing fresh query', {
      sessionId,
      from: appliedModel,
      to: modelForDaemon,
    });
  }

  // 同理:旧 query 没挂 kwork_team，attach 回去补不上，开关刚打开时要重起。
  const soloTeamNeedsFresh = soloTeamMounted && !wasAwbCcSoloTeamMounted(sessionId);
  if (soloTeamNeedsFresh) {
    log.info('awb cc-mgr: kwork_team newly enabled, forcing fresh query', { sessionId });
  }

  const previousServers = readAwbCcMcpServers(sessionId);
  const { remoteQuery, dispose } = await openAwbCcManagerSession({
    sessionId,
    startParams: startParamsForDaemon,
    claudeBinaryPath: claudeBin,
    ...(opts.forceFreshQuery === true || modelDrifted || soloTeamNeedsFresh || previousServers === undefined
      ? { forceFreshQuery: true }
      : {}),
    onSessionResolved: (attached) => {
      const servers = attached ? previousServers! : injectedCapabilities;
      setDesktopMcpProxySessionServers(sessionId, servers);
      if (!attached) writeAwbCcMcpServers(sessionId, servers);
    },
    onApprovalRequest: onApprovalRequest as
      ((params: ApprovalRequestParams) => Promise<ApprovalRequestResult>) | undefined,
    onOAuthRefresh: onOAuthRefresh as
      ((params: OAuthRefreshParams) => Promise<OAuthRefreshResult>) | undefined,
    // 确认卡 + 提交完全复用本机那条链路(脱敏、环境信息、双身份、四种取消
    // reason、9 分钟超时、账本记账),这里只把 workingDir 补回去 —— 节点侧的
    // bundle 不知道桌面的 awb:// 工作目录。
    onIssueSubmit: async (params: IssueSubmitParams): Promise<IssueSubmitResult> => {
      const { submitGithubIssueForSession } = await import('../github-issue/index.js');
      return submitGithubIssueForSession({
        sessionId: params.sessionId,
        // 这里恒为 'claude-code' 是正确的, 不是漏参数化: onIssueSubmit 是 cc-mgr
        // WS 协议的 reverse-RPC handler, 本函数(openAwbCcQueryFactory)只服务 Claude
        // 会话。Codex 走独立协议 (app-server), 没有等价的 reverse-RPC 通道可以
        // 落到这个 handler 上 —— 见 codex-cc.ts 头部注释。
        agentKind: 'claude-code',
        workingDir: cwd || '',
        title: params.title,
        body: params.body,
        type: params.type,
        includeRelatedLogs: params.includeRelatedLogs === true,
      });
    },
    // 桌面能力的 tools/list / tools/call 落回桌面本机执行。会话身份由这里补
    // 回去 —— 节点侧的 bundle 不知道桌面的工作目录, 也不知道自己服务的是哪个
    // 引擎、哪台远端主机。
    onMcpProxy: async (params: McpProxyParams): Promise<McpProxyResult> =>
      handleDesktopMcpProxy(params, {
        workingDir: cwd ?? '',
        agentKind: 'claude-code',
        remoteHostId: opts.remoteHostId,
        ...(opts.sessionInstanceId ? { sessionInstanceId: opts.sessionInstanceId } : {}),
        // 子代理调用只限根代理的工具(ask_user_question_async 等)时,daemon 按 startParams
        // 里的 root-only toolGuards 在派发前就拒掉;能透传到这里的调用来自根代理。
        rootCallerAttested: true,
      }),
    // 用户自定义本机 MCP 的字节隧道。另一端是 MCP Apps Host 的 facade(卡片按会话
    // 落库,要会话身份),Host 不可用时退回直接 spawn 本机命令。
    onMcpStream: (params) =>
      handleDesktopMcpStream(params, { agentKind: 'claude-code', workingDir: cwd ?? '' }),
  });

  if (modelForDaemon) writeAwbCcAppliedModel(sessionId, modelForDaemon);
  writeAwbCcSoloTeamMounted(sessionId, soloTeamMounted);

  // Mirror the SSH path: transport disposer chains into remoteQuery.close.
  return Object.assign(remoteQuery, {
    close: async () => {
      // 会话结束 → 收掉这个 session 名下的进程内 MCP 实例(浏览器标签页归属、
      // CUA driver 会话随之释放)以及用户自定义本机 MCP 的真实子进程。放在
      // dispose 之前:dispose 会拆掉传输层。
      disposeDesktopMcpProxySession(sessionId);
      disposeCustomMcpStreamSession(sessionId);
      return dispose();
    },
  }) as unknown;
}
