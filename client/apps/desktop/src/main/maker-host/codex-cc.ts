/**
 * AWB variant of Codex session glue — 对标 awb-cc.ts 的 openAwbCcQueryFactory,
 * 但适配的协议形状不同 (见下方"与 awb-cc.ts 的结构性差异")。
 *
 * Claude 的远端路径 (awb-cc.ts) 桥接的是 cc-mgr 自造的高层协议:
 * `remoteCcQueryFactory` 拿到完整 `startParams` (含 cwd / mcpServers / env),
 * 在发去 daemon 前当场改写。Codex 走官方 app-server 协议, transport 钩子
 * `getRemoteCodexTransport(remoteHostId): Transport` 是字节级、拿不到 per-session
 * 上下文, 所以 per-session 的准备工作走另一个钩子 `prepareRemoteCodexSession`
 * (`packages/maker-core/src/agents/base-agent.ts`): CodexAgent.startSession 在
 * thread/start 之前调它一次, 把返回的 `config` 合进 `ThreadStartParams.config`、
 * 把 `developerInstructionsAppend` 并进产品提示词。本文件就是这个钩子的实现。
 *
 * 工作目录不在这里翻: `opts.workingDir` / `ThreadStartParams.cwd` 由 maker-core
 * 逐字透传, 桌面口径 (`awb://` / `ssh://`) → Server 真实路径的翻译统一在
 * awb-codex-transport.ts 的出站帧上做 (那里才是协议边界, 见该文件头部注释)。
 */

import {
  KWORK_HELPER_BUNDLE_PATH,
  KWORK_HELPER_NODE_BIN,
  KWORK_PROXY_BUNDLE_PATH,
  KWORK_PROXY_NODE_BIN,
  KWORK_SSH_BUNDLE_PATH,
  KWORK_SSH_MCP_SERVER,
  KWORK_SSH_NODE_BIN,
  SSH_TOOL_DISABLED_NOTE,
  PROXIED_DESKTOP_CAPABILITIES,
  kworkMemoryMcpArgs,
  listAwbCustomStdioMcpIds,
  requireAwbClient,
} from './awb-cc.js';
import {
  KWORK_ISSUE_MCP_SERVER,
  KWORK_MEMORY_MCP_SERVER,
  type McpProxyParams,
} from '@cindy/maker-cc-manager';
import { resolveMemoryScopeKey } from '@cindy/maker-core';
import { parseSshProjectWorkingDir } from '../../shared/awbProfile.js';
import { openAwbCcCallbackBridge } from '../awb/ccBridge.js';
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
import { isAttestedCodexRootThread } from '../mcp-integrations/codexThreadCaller.js';
import {
  KWORK_TEAM_MCP_COMMAND,
  KWORK_TEAM_MCP_SERVER,
  attachSoloTeamTools,
  kworkTeamMcpArgs,
} from '../awb/soloTeam.js';
import { createLogger } from '../logger.js';
import { createPluginRegistry } from './plugins/index.js';

import { getCustomMcpProviders } from '../mcp-integrations/custom-mcp-registry.js';

const log = createLogger('maker-host/codex-cc');

/** codex 的 tools/call 在 `params._meta.threadId` 带上发起调用的 thread。 */
function codexThreadIdOf(params: McpProxyParams): string | undefined {
  const call = params.params as { _meta?: { threadId?: unknown } } | undefined;
  const threadId = call?._meta?.threadId;
  return typeof threadId === 'string' && threadId ? threadId : undefined;
}

/**
 * 每个 AWB-backed codex 会话一条回连桥。会话重开(rewind / 换模型重建 thread)会
 * 对同一个 sessionId 再调一次 prepare —— 旧桥必须先收掉,否则 daemon 侧同一个
 * sessionId 的路由被新连接顶掉后,旧 WS 还挂着白占一条连接。
 */
const callbackBridges = new Map<string, { dispose: () => void }>();

/** 会话结束时收掉回连桥与进程内 MCP 实例。register.ts 的 session disposer 调它。 */
export function closeAwbCodexCallbackBridge(sessionId: string): void {
  const bridge = callbackBridges.get(sessionId);
  if (bridge) {
    callbackBridges.delete(sessionId);
    try {
      bridge.dispose();
    } catch {
      /* ignore */
    }
  }
  disposeDesktopMcpProxySession(sessionId);
  disposeCustomMcpStreamSession(sessionId);
}

/**
 * AWB-backed codex 会话的出口 proxy 就绪状态(契约 §4.5/决策 3: proxy 起在
 * Server、per operator 一份, 桌面不持有、不拼 `-c` 参数, 只需要知道它活不活)。
 *
 * RPC 失败 / 字段缺失一律当 false(fail-closed: 宁可少报"活着", 不要让请求悄悄
 * 走一个其实没起来的 proxy)。
 */
export async function resolveAwbCodexProxyActive(): Promise<boolean> {
  const c = requireAwbClient();
  try {
    const caps = await c.rpc<{ codex_proxy_active?: boolean }>('agent_capabilities', {
      agent: 'codex',
    });
    return caps?.codex_proxy_active === true;
  } catch (err) {
    log.debug('awb agent_capabilities codex_proxy_active lookup failed (defaulting to false)', {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * kwork_* MCP 供给, 产出 codex `ThreadStartParams.config` 的扁平点号键
 * (`mcp_servers.<name>.command` / `.args`) —— 与 capability-routing.ts 的
 * `mcp_servers.<name>.enabled`、codexEnvironment.ts 的 `mcp_servers.<name>.url`
 * 同一种写法。
 *
 * 供给与 Claude 一份名单(awb-cc.ts 同名逻辑):
 *
 * - `kwork_ssh` 就在节点上以 operator 身份干活, 读该 operator 自己的
 *   `$HOME/.ssh`, 不回连桌面。`--session <sessionId>` 让 bundle 读到本会话已绑定
 *   的 SSH 目标(见 `bindSshSessionTarget`), ssh_* 工具才能默认本项目的主机与目录。
 * - `kwork_memory` 同样在节点上以 operator 身份干活, 记忆就存在 Server 上;
 *   有回连 env 时也带上, 只给 session_search 回桌面搜本机聊天记录用。
 * - `kwork_issue` 与桌面能力代理是**回连型 bundle**: 起来后按 env 里的
 *   `CC_MGR_SOCK` + `CC_MGR_SESSION_ID` 连回 cc-mgr daemon, 由 daemon reverse-RPC
 *   到桌面执行(确认卡、浏览器、屏幕、自动化任务都只存在于用户那台电脑上)。
 *
 * codex 与 Claude 的差别只在**回连 env 由谁注入**: Claude 的 query/start 经过
 * cc-mgr, daemon 自己就把 env 塞进子进程; codex 走官方 app-server, 链路里没有
 * daemon, 所以桌面先经 `callback/attach` 从 daemon 取回同一份 env(那是唯一知道
 * socket 路径的地方), 再按 codex 的扁平点号键写进 `ThreadStartParams.config`。
 * `mcp_servers.<name>.env` 是 codex 原生支持的配置项(见 config.toml 的
 * `[mcp_servers.<name>.env]`)。
 *
 * 拿不到回连 env 时(daemon 太老 / 没配 socket 路径)只下发节点本地的 kwork_ssh /
 * kwork_memory(不带 session_search)—— 口径与 cc-mgr 的 `withHelperCallbackEnv`
 * 一致: 不留必失败的工具。
 */
/**
 * codex 单次 MCP 工具调用默认只等 60s,远短于 host_exec / ssh_exec / 传文件的
 * 540s 上限。与 Claude 会话同样给到 10 分钟,两个引擎的超时规则才一致。
 */
const AWB_CODEX_MCP_TOOL_TIMEOUT_SEC = 600;

export function buildAwbCodexMcpServersConfig(opts: {
  sessionId: string;
  workingDir: string;
  /**
   * maker-core 传下来的裸会话 remoteHostId。与提示词侧 buildMemoryScopeKey 的
   * 入参同一个值,不得在此补默认值 —— 详见 desktopMcpProxy 的
   * DesktopMcpSessionIdentity。
   */
  remoteHostId: string | undefined;
  /** cc-mgr 侧算好的回连 env;null = 回连不可用,只下发节点本地的 bundle。 */
  callbackEnv: Record<string, string> | null;
  /** 记忆分区键;null = 本会话不开记忆。与提示词侧拼 MEMORY.md 索引用的是同一个键。 */
  memoryScopeKey: string | null;
  /** Solo 团队工具令牌已就绪(attachSoloTeamTools);false = 开关关了,不挂。 */
  soloTeam: boolean;
}): Record<string, unknown> {
  // 每个 `mcp_servers.<name>` 条目都必须带 command / url:codex 加载配置时,缺 transport
  // 的条目(哪怕只写了 enabled=false)会让整个 thread/start、thread/resume 报
  // "invalid transport" 起不来。关着的能力整条不写,codex 里自然就没有它。
  const sshEnabled = createPluginRegistry().isEnabled('ssh');
  const providedServers: string[] = [];
  const config: Record<string, unknown> = {};
  if (sshEnabled) {
    config[`mcp_servers.${KWORK_SSH_MCP_SERVER}.enabled`] = true;
    config[`mcp_servers.${KWORK_SSH_MCP_SERVER}.command`] = KWORK_SSH_NODE_BIN;
    config[`mcp_servers.${KWORK_SSH_MCP_SERVER}.args`] = [
      KWORK_SSH_BUNDLE_PATH,
      '--session',
      opts.sessionId,
    ];
    config[`mcp_servers.${KWORK_SSH_MCP_SERVER}.tool_timeout_sec`] = AWB_CODEX_MCP_TOOL_TIMEOUT_SEC;
  }
  if (opts.memoryScopeKey !== null) {
    config[`mcp_servers.${KWORK_MEMORY_MCP_SERVER}.command`] = KWORK_SSH_NODE_BIN;
    config[`mcp_servers.${KWORK_MEMORY_MCP_SERVER}.args`] = kworkMemoryMcpArgs(opts.memoryScopeKey);
    config[`mcp_servers.${KWORK_MEMORY_MCP_SERVER}.tool_timeout_sec`] = AWB_CODEX_MCP_TOOL_TIMEOUT_SEC;
  }
  if (opts.soloTeam) {
    config[`mcp_servers.${KWORK_TEAM_MCP_SERVER}.command`] = KWORK_TEAM_MCP_COMMAND;
    config[`mcp_servers.${KWORK_TEAM_MCP_SERVER}.args`] = kworkTeamMcpArgs(opts.sessionId);
    config[`mcp_servers.${KWORK_TEAM_MCP_SERVER}.tool_timeout_sec`] = AWB_CODEX_MCP_TOOL_TIMEOUT_SEC;
  }
  // HTTP endpoints connect directly from the node, independently of Desktop callback availability.
  for (const provider of getCustomMcpProviders()) {
    Object.assign(config, provider.toCodexSessionConfig({
      agentKind: 'codex', workingDir: opts.workingDir,
      sessionId: opts.sessionId,
    }));
  }
  const { callbackEnv } = opts;
  if (!callbackEnv) {
    setDesktopMcpProxySessionServers(opts.sessionId, providedServers);
    return config;
  }
  // 记忆读写不靠回连;带上坐标只为 session_search 回桌面搜本机聊天记录。
  if (opts.memoryScopeKey !== null) {
    config[`mcp_servers.${KWORK_MEMORY_MCP_SERVER}.env`] = { ...callbackEnv };
  }
  const addCallbackServer = (name: string, command: string, args: string[]): void => {
    config[`mcp_servers.${name}.command`] = command;
    config[`mcp_servers.${name}.args`] = args;
    config[`mcp_servers.${name}.env`] = { ...callbackEnv };
    config[`mcp_servers.${name}.tool_timeout_sec`] = AWB_CODEX_MCP_TOOL_TIMEOUT_SEC;
  };

  addCallbackServer(KWORK_ISSUE_MCP_SERVER, KWORK_HELPER_NODE_BIN, [
    KWORK_HELPER_BUNDLE_PATH,
  ]);
  // 桌面能力:只在用户开着对应开关时下发。关着时整个不出现 —— 让模型看见一个
  // 只会回 CAPABILITY_DISABLED 的工具面毫无意义。判据与 Claude 逐字同源。
  for (const capability of PROXIED_DESKTOP_CAPABILITIES) {
    if (!isDesktopMcpProxyEnabled(capability, {
      sessionId: opts.sessionId,
      workingDir: opts.workingDir,
      agentKind: 'codex',
      remoteHostId: opts.remoteHostId,
    })) continue;
    providedServers.push(capability);
    config[`mcp_servers.${capability}.enabled`] = true;
    addCallbackServer(capability, KWORK_PROXY_NODE_BIN, [
      KWORK_PROXY_BUNDLE_PATH,
      '--server',
      capability,
    ]);
  }
  // 用户自定义的本机命令(stdio)类型 MCP:与 awb-cc.ts 同一份 id 列表、同一条
  // 回连型代理 bundle 通道——"配了就生效",不需要额外开关。原因与 Claude 那侧
  // 完全一样:用户填的是真实本机命令(假设跟目标应用同一台机器),执行节点
  // 摸不到用户的 Blender,必须换成代理 bundle 调用。远程(http/sse)MCP 不经桌面
  // 隧道。
  for (const id of listAwbCustomStdioMcpIds()) {
    addCallbackServer(id, KWORK_PROXY_NODE_BIN, [KWORK_PROXY_BUNDLE_PATH, '--server', id]);
  }
  setDesktopMcpProxySessionServers(opts.sessionId, providedServers);
  return config;
}

/**
 * 把这个会话的 ssh_* 工具指向它所属项目的主机与目录。
 *
 * 与 awb-cc.ts 的同名函数是同一条 RPC、同一份语义 —— 两个引擎的 kwork_ssh
 * bundle 读的是 Server 上同一张会话绑定表。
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
    // 会话照常可用; ssh_* 工具只是需要模型显式带上 host。
    log.warn('awb codex ssh target bind failed', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 告诉 codex 这个 SSH 项目的文件到底在哪。普通 AWB 会话返回 ''。
 *
 * 工具名按 codex 的工具面写: 它没有 Claude 那套 Read / Write / Edit / Glob / Grep,
 * 命令走 `shell`、改文件走 `apply_patch`, 读文件也是用 `shell` 跑 cat/sed/rg。
 */
function sshProjectNote(cwd: string | undefined, sshEnabled: boolean): string {
  const target = parseSshProjectWorkingDir(cwd);
  if (!target) return '';
  const { host, dir } = target;
  return (
    `本项目的文件在远程主机 ${host} 的 ${dir} 目录下，不在你的当前工作目录里。\n` +
    (sshEnabled
      ? '读写这些文件必须用 kwork_ssh 的 ssh_read / ssh_write / ssh_edit / ssh_list / ' +
        'ssh_glob / ssh_grep，命令用 ssh_exec；这些工具已经默认指向本项目的主机和目录。\n'
      : SSH_TOOL_DISABLED_NOTE) +
    '你自己的 shell 与 apply_patch 作用在服务端的一个临时目录上，对本项目文件无效 —— ' +
    '用它们不会报错，但改不到任何东西。临时目录只适合放草稿和下载的文件。\n' +
    '用户在对话框里拖入或粘贴的附件会上传到这个临时目录的 uploads/ 下，' +
    '用 shell 按相对路径读（不是 ssh_read，它们不在远程主机上）。'
  );
}

/**
 * `deps.prepareRemoteCodexSession` 的桌面实现:AWB-backed codex 会话在
 * thread/start 之前的一次性准备。
 *
 * `workingDir` 是**桌面口径**(`awb://<ws>` 或 `ssh://host/dir`) —— MCP 代理的
 * per-project 门禁与 SSH 目标绑定都按这个口径判, 不要先翻成 Server 真实路径。
 */
export async function openAwbCodexSession(opts: {
  sessionId: string;
  workingDir: string;
  /**
   * maker-core 传下来的裸会话 remoteHostId(AWB 项目 'awb',SSH 项目是 ssh host
   * id,缺省时 undefined)。与提示词侧 buildMemoryScopeKey 的入参是同一个值。
   */
  remoteHostId: string | undefined;
  /** 与提示词侧同一个归一后的值(maker-core 已按 AWB / review 归一)。 */
  makerMemoryEnabled: boolean;
}): Promise<{
  config: Record<string, unknown>;
  developerInstructionsAppend: string;
  makerMemoryAvailable: boolean;
  resetDesktopMcpStreams: () => void;
}> {
  await bindSshSessionTarget(opts.sessionId, opts.workingDir);

  // 同一 sessionId 重开(rewind / 重建 thread)先收掉上一条桥。
  closeAwbCodexCallbackBridge(opts.sessionId);
  let callbackEnv: Record<string, string> | null = null;
  try {
    const bridge = await openAwbCcCallbackBridge({
      sessionId: opts.sessionId,
      // 确认卡 + 提交完全复用本机那条链路(脱敏、环境信息、双身份、取消 reason、
      // 超时、账本记账),这里只把 workingDir 与引擎补回去 —— 节点侧的 bundle
      // 不知道桌面的 awb:// 工作目录, 也不知道自己服务的是哪个引擎。
      onIssueSubmit: async (params) => {
        const { submitGithubIssueForSession } = await import('../github-issue/index.js');
        return submitGithubIssueForSession({
          sessionId: params.sessionId,
          agentKind: 'codex',
          workingDir: opts.workingDir,
          title: params.title,
          body: params.body,
          type: params.type,
          includeRelatedLogs: params.includeRelatedLogs === true,
        });
      },
      onMcpProxy: async (params) =>
        handleDesktopMcpProxy(params, {
          workingDir: opts.workingDir,
          agentKind: 'codex',
          remoteHostId: opts.remoteHostId,
          // codex 的 tools/call 带 `_meta.threadId`;是本会话根 thread 才算根代理调用
          // (Worker 回报 Lead 的 send_to_lead 要这个证明)。子代理 thread 不置位。
          ...(isAttestedCodexRootThread(codexThreadIdOf(params), opts.sessionId)
            ? { rootCallerAttested: true }
            : {}),
        }),
      // 用户自定义本机 MCP 的字节隧道,与 Claude 那侧完全一样;卡片按会话落库,
      // 要会话身份。
      onMcpStream: (params) =>
        handleDesktopMcpStream(params, { agentKind: 'codex', workingDir: opts.workingDir }),
    });
    callbackBridges.set(opts.sessionId, bridge);
    callbackEnv = bridge.env;
  } catch (err) {
    // 回连桥起不来不该让整个会话失败 —— kwork_ssh 与模型本身都不依赖它。
    // 但要留一条明确的日志:失败方式否则就是「那七八个工具凭空少了」。
    log.warn('awb codex callback bridge unavailable — 桌面能力 MCP 本次不下发', {
      sessionId: opts.sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const config = buildAwbCodexMcpServersConfig({
    sessionId: opts.sessionId,
    workingDir: opts.workingDir,
    remoteHostId: opts.remoteHostId,
    callbackEnv,
    soloTeam: await attachSoloTeamTools(opts.sessionId),
    // 提示词侧按 maker-core 归一后的 makerMemoryEnabled 决定注不注 rules + MEMORY.md
    // 索引, 工具面必须同源同值。
    memoryScopeKey: opts.makerMemoryEnabled
      ? await resolveMemoryScopeKey(opts.workingDir, opts.remoteHostId)
      : null,
  });
  // Codex 子代理在 AWB 下由 Server 侧「智能调配」统一负责(扩展目录 + 模型清单提示,
  // 见 awb_node/session/codex_host.py),桌面不再注入任何 `agents.*` 或 multi-agent
  // 提示 —— 桌面注入的 `multi_agent_mode_hint_text` 会盖掉 Server 那份模型清单提示。
  const projectNote = sshProjectNote(
    opts.workingDir,
    config[`mcp_servers.${KWORK_SSH_MCP_SERVER}.enabled`] === true,
  );
  const unsupported = getCustomMcpProviders().filter((provider) => provider.transport === 'sse');
  const developerInstructionsAppend = [projectNote, unsupported.length > 0
    ? `以下自定义 MCP 使用 SSE，当前 Codex 引擎不支持，因此本会话未加载：${unsupported.map((p) => p.name).join('、')}。请使用 Claude 模式，或在服务提供 Streamable HTTP 端点时修改配置。`
    : ''].filter(Boolean).join('\n\n');
  // 报「工具面上真有没有」而不是「该不该有」。maker-core 据此同步撤回提示词里的
  // 记忆规则。
  const makerMemoryAvailable = Object.prototype.hasOwnProperty.call(
    config,
    `mcp_servers.${KWORK_MEMORY_MCP_SERVER}.command`,
  );
  log.info('awb codex session prepared', {
    sessionId: opts.sessionId,
    workingDir: opts.workingDir,
    callbackBridge: callbackEnv !== null,
    makerMemoryAvailable,
    mcpServers: [...new Set(
      Object.keys(config).map((k) => k.split('.')[1]).filter((n): n is string => Boolean(n)),
    )],
    sshProjectNote: projectNote.length > 0,
  });
  return {
    config, developerInstructionsAppend, makerMemoryAvailable,
    resetDesktopMcpStreams: () => disposeCustomMcpStreamSession(opts.sessionId),
  };
}
