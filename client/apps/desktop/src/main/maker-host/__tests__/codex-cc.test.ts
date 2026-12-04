/**
 * codex-cc.ts = `deps.prepareRemoteCodexSession` 的桌面实现。
 *
 * 断言口径:验的是**发出去的那份 config 本身**(codex 扁平点号键的字面形状),
 * 不是"某个 mock 被拼进了字符串"—— 键名拼错、`--session` 丢了、回连 env 没跟上、
 * SSH 项目提示写成 Claude 的工具名, 这些才是真正会让远端会话功能性失效的东西。
 *
 * `./awb-cc.js` 里只 mock 掉需要网络的 `requireAwbClient`, bundle 路径常量给真值:
 * 路径写错就是 MCP 起不来, 用 mock 值断言等于什么都没测。
 */

import { describe, expect, it, vi, beforeEach, beforeAll } from 'vitest';

const customProviders = vi.hoisted(() => ({ current: [] as unknown[] }));
vi.mock('../../mcp-integrations/custom-mcp-registry.js', () => ({
  getCustomMcpProviders: () => customProviders.current,
}));
import { CustomMcpProvider } from '../../mcp-integrations/custom-mcp-provider.js';
// Prepare the dependency graph once; per-case time measures the behavior under test.
beforeAll(async () => { await import('../codex-cc.js'); });

const rpcMock = vi.fn(async () => ({}));
const isPluginEnabled = vi.fn(() => true);
vi.mock('../plugins/index.js', () => ({
  createPluginRegistry: () => ({ isEnabled: isPluginEnabled }),
}));
const openCallbackBridgeMock = vi.fn();
/** 桌面能力开关的桩:全部能力默认开。签名与真实实现同形,便于需要时收窄。 */
const isProxyEnabledMock = vi.fn(
  (
    server: string,
    opts: {
      sessionId: string;
      workingDir: string;
      agentKind: string;
      remoteHostId: string | undefined;
    },
  ) => {
    void server;
    void opts;
    return true;
  },
);
const disposeProxySessionMock = vi.fn();
const setSessionServers = vi.fn();
/** 默认没有用户自定义的本机 stdio MCP —— 各用例按需 mockReturnValue 覆盖。 */
const listCustomStdioMcpIdsMock = vi.fn((): string[] => []);

/** cc-mgr daemon 会给出的那份回连 env(含继承项 + 两个坐标)。 */
const CALLBACK_ENV = {
  PATH: '/usr/bin:/bin',
  HOME: '/data/operators/alice/home',
  CC_MGR_SOCK: '/data/operators/alice/state/ccmgr/op_alice.sock',
  CC_MGR_SESSION_ID: 's1',
};

vi.mock('../awb-cc.js', () => ({
  KWORK_SSH_MCP_SERVER: 'kwork_ssh',
  KWORK_SSH_BUNDLE_PATH: '/opt/awb/cc-mgr/kwork-ssh.cjs',
  KWORK_SSH_NODE_BIN: 'node',
  SSH_TOOL_DISABLED_NOTE: '用户已在设置 → 工具关闭「SSH 远程命令」，当前无法操作远程项目文件。',
  KWORK_HELPER_BUNDLE_PATH: '/opt/awb/cc-mgr/kwork-helper.cjs',
  KWORK_HELPER_NODE_BIN: 'node',
  KWORK_PROXY_BUNDLE_PATH: '/opt/awb/cc-mgr/kwork-mcp-proxy.cjs',
  KWORK_PROXY_NODE_BIN: 'node',
  PROXIED_DESKTOP_CAPABILITIES: [
    'kwork_browser',
    'kwork_computer',
    'kwork_host',
    'kwork_scheduler',
    'kwork_helper',
    'kwork_docs',
    'kwork_mcp',
    'kwork_orca',
    'orca_worker_bridge',
  ],
  kworkMemoryMcpArgs: (scopeKey: string) => [
    '--no-warnings',
    '/opt/awb/cc-mgr/kwork-memory.cjs',
    '--scope',
    scopeKey,
  ],
  listAwbCustomStdioMcpIds: listCustomStdioMcpIdsMock,
  requireAwbClient: () => ({ rpc: rpcMock }),
}));

const attachSoloTeamToolsMock = vi.fn();
vi.mock('../../awb/soloTeam.js', () => ({
  KWORK_TEAM_MCP_SERVER: 'kwork_team',
  KWORK_TEAM_MCP_COMMAND: 'python3',
  kworkTeamMcpArgs: (id: string) => ['/opt/awb/libexec/awb-team-mcp.py', '--session', id],
  attachSoloTeamTools: attachSoloTeamToolsMock,
}));

vi.mock('../../awb/ccBridge.js', () => ({
  openAwbCcCallbackBridge: openCallbackBridgeMock,
}));

vi.mock('../../mcp-integrations/desktopMcpProxy.js', () => ({
  setDesktopMcpProxySessionServers: setSessionServers,
  isDesktopMcpProxyEnabled: isProxyEnabledMock,
  handleDesktopMcpProxy: vi.fn(),
  disposeDesktopMcpProxySession: disposeProxySessionMock,
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const disposeBridgeMock = vi.fn();

beforeEach(() => {
  customProviders.current = [];
  isPluginEnabled.mockReset().mockReturnValue(true);
  setSessionServers.mockClear();
  rpcMock.mockClear();
  rpcMock.mockResolvedValue({});
  disposeBridgeMock.mockClear();
  disposeProxySessionMock.mockClear();
  isProxyEnabledMock.mockClear();
  isProxyEnabledMock.mockReturnValue(true);
  listCustomStdioMcpIdsMock.mockClear();
  listCustomStdioMcpIdsMock.mockReturnValue([]);
  attachSoloTeamToolsMock.mockReset();
  attachSoloTeamToolsMock.mockResolvedValue(false);
  openCallbackBridgeMock.mockReset();
  openCallbackBridgeMock.mockResolvedValue({
    env: CALLBACK_ENV,
    dispose: disposeBridgeMock,
  });
});

/** config 里出现过的 MCP server 名(只看 mcp_servers.<name>.* 键)。 */
function serversOf(config: Record<string, unknown>): string[] {
  return [
    ...new Set(
      Object.keys(config)
        .filter((k) => k.startsWith('mcp_servers.'))
        .map((k) => k.split('.')[1])
        .filter((n): n is string => Boolean(n)),
    ),
  ];
}

/** codex 拒绝加载缺 transport 的条目(哪怕只写 enabled=false),整个会话起不来。 */
function expectEveryServerHasTransport(config: Record<string, unknown>): void {
  for (const name of serversOf(config)) {
    const hasTransport =
      typeof config[`mcp_servers.${name}.command`] === 'string'
      || typeof config[`mcp_servers.${name}.url`] === 'string';
    expect(hasTransport, `mcp_servers.${name} 缺 command/url`).toBe(true);
  }
}

const ALL_CALLBACK_SERVERS = [
  'kwork_issue',
  'kwork_browser',
  'kwork_computer',
  'kwork_host',
  'kwork_scheduler',
  'kwork_helper',
  'kwork_docs',
  'kwork_mcp',
];

describe('buildAwbCodexMcpServersConfig', () => {
  const base = {
    sessionId: 's1',
    workingDir: 'awb://ws',
    remoteHostId: 'awb',
    memoryScopeKey: 'ssh:awb:awb://ws' as string | null,
    soloTeam: false,
  };

  it('产出 codex 扁平点号键, kwork_ssh 必须带 --session <sessionId>', async () => {
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    const out = buildAwbCodexMcpServersConfig({ ...base, callbackEnv: CALLBACK_ENV });
    // 嵌套 { command, args } 没有消费点 —— 只有扁平键会被 ThreadStartParams.config 认。
    expect(out.kwork_ssh).toBeUndefined();
    expect(out['mcp_servers.kwork_ssh.command']).toBe('node');
    expect(out['mcp_servers.kwork_ssh.args']).toEqual([
      '/opt/awb/cc-mgr/kwork-ssh.cjs',
      '--session',
      's1',
    ]);
  });

  it.each(['awb://ws', 'ssh://box/srv/app'])('%s: SSH 关闭时整条不下发，打开后恢复', async (workingDir) => {
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    isPluginEnabled.mockReturnValue(false);
    const disabled = buildAwbCodexMcpServersConfig({ ...base, workingDir, callbackEnv: null });
    expect(serversOf(disabled)).not.toContain('kwork_ssh');
    expectEveryServerHasTransport(disabled);
    expect(disabled['mcp_servers.kwork_memory.command']).toBe('node');
    expect(isPluginEnabled).toHaveBeenCalledWith('ssh');

    isPluginEnabled.mockReturnValue(true);
    const enabled = buildAwbCodexMcpServersConfig({ ...base, workingDir, callbackEnv: CALLBACK_ENV });
    expect(enabled['mcp_servers.kwork_ssh.enabled']).toBe(true);
    expect(enabled['mcp_servers.kwork_ssh.command']).toBe('node');
  });

  it.each(['awb://ws', 'ssh://box/srv/app'])('%s: 桌面能力关闭时整条不下发，重启读取新开关', async (workingDir) => {
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    const names = ['kwork_browser', 'kwork_computer', 'kwork_docs', 'kwork_host', 'kwork_orca', 'orca_worker_bridge'];
    isProxyEnabledMock.mockReturnValue(false);
    const disabled = buildAwbCodexMcpServersConfig({ ...base, workingDir, callbackEnv: CALLBACK_ENV });
    for (const name of names) expect(serversOf(disabled)).not.toContain(name);
    expectEveryServerHasTransport(disabled);
    expect(setSessionServers).toHaveBeenLastCalledWith('s1', []);
    isProxyEnabledMock.mockReturnValue(true);
    const enabled = buildAwbCodexMcpServersConfig({ ...base, workingDir, callbackEnv: CALLBACK_ENV });
    for (const name of names) {
      expect(enabled[`mcp_servers.${name}.enabled`]).toBe(true);
      expect(enabled[`mcp_servers.${name}.command`]).toBe('node');
    }
    expectEveryServerHasTransport(enabled);
    expect(setSessionServers).toHaveBeenLastCalledWith('s1', expect.arrayContaining(names));
  });

  it('回连不可用、SSH 与桌面能力全关时，不留任何缺 transport 的条目', async () => {
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    isPluginEnabled.mockReturnValue(false);
    isProxyEnabledMock.mockReturnValue(false);
    expectEveryServerHasTransport(buildAwbCodexMcpServersConfig({ ...base, callbackEnv: null }));
    expectEveryServerHasTransport(buildAwbCodexMcpServersConfig({ ...base, callbackEnv: CALLBACK_ENV }));
  });

  it('回连可用时把 kwork_issue 与七个桌面能力代理一起下发', async () => {
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    const out = buildAwbCodexMcpServersConfig({ ...base, callbackEnv: CALLBACK_ENV });
    const servers = serversOf(out);
    for (const name of ALL_CALLBACK_SERVERS) expect(servers).toContain(name);
    expect(servers).toContain('kwork_ssh');
  });

  it('每个回连型 server 都带上 daemon 给的回连 env —— 少一个就是必失败的工具', async () => {
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    const out = buildAwbCodexMcpServersConfig({ ...base, callbackEnv: CALLBACK_ENV });
    for (const name of ALL_CALLBACK_SERVERS) {
      expect(out[`mcp_servers.${name}.env`]).toEqual(CALLBACK_ENV);
    }
    // kwork_ssh 在节点上自食其力, 不需要回连坐标, 也不带任何 env。
    expect(out['mcp_servers.kwork_ssh.env']).toBeUndefined();
  });

  it('bundle 路径与 --server 参数按能力分开, 不是同一个壳', async () => {
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    const out = buildAwbCodexMcpServersConfig({ ...base, callbackEnv: CALLBACK_ENV });
    expect(out['mcp_servers.kwork_issue.args']).toEqual([
      '/opt/awb/cc-mgr/kwork-helper.cjs',
    ]);
    expect(out['mcp_servers.kwork_browser.args']).toEqual([
      '/opt/awb/cc-mgr/kwork-mcp-proxy.cjs',
      '--server',
      'kwork_browser',
    ]);
    expect(out['mcp_servers.kwork_docs.args']).toEqual([
      '/opt/awb/cc-mgr/kwork-mcp-proxy.cjs',
      '--server',
      'kwork_docs',
    ]);
  });

  it('用户自定义本机 MCP(stdio)同样走代理 bundle, 不是原始命令', async () => {
    listCustomStdioMcpIdsMock.mockReturnValue(['blender']);
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    const out = buildAwbCodexMcpServersConfig({ ...base, callbackEnv: CALLBACK_ENV });
    expect(serversOf(out)).toContain('blender');
    // 不是用户填的 uvx / blender-mcp 之类的原始命令 —— 执行节点摸不到用户的 Blender。
    expect(out['mcp_servers.blender.command']).toBe('node');
    expect(out['mcp_servers.blender.args']).toEqual([
      '/opt/awb/cc-mgr/kwork-mcp-proxy.cjs',
      '--server',
      'blender',
    ]);
    expect(out['mcp_servers.blender.env']).toEqual(CALLBACK_ENV);
  });

  it('每个 server 都把单次工具调用超时放宽到 10 分钟, 与 Claude 会话一致', async () => {
    listCustomStdioMcpIdsMock.mockReturnValue(['blender']);
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    const out = buildAwbCodexMcpServersConfig({ ...base, callbackEnv: CALLBACK_ENV });
    // codex 默认只等 60s, host_exec / ssh_exec 的 540s 上限会被它先切断。
    for (const name of serversOf(out)) {
      expect(out[`mcp_servers.${name}.tool_timeout_sec`]).toBe(600);
    }
  });

  it('拿不到回连 env 时用户自定义本机 MCP 也不下发 —— 同样是必失败的工具', async () => {
    listCustomStdioMcpIdsMock.mockReturnValue(['blender']);
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    const out = buildAwbCodexMcpServersConfig({ ...base, callbackEnv: null });
    expect(serversOf(out)).not.toContain('blender');
  });

  it('soloTeam 才挂 kwork_team, 静态条目带 --session; 不依赖回连 env', async () => {
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    expect(serversOf(buildAwbCodexMcpServersConfig({ ...base, callbackEnv: null }))).not.toContain(
      'kwork_team',
    );
    const out = buildAwbCodexMcpServersConfig({ ...base, callbackEnv: null, soloTeam: true });
    expect(out['mcp_servers.kwork_team.command']).toBe('python3');
    expect(out['mcp_servers.kwork_team.args']).toEqual([
      '/opt/awb/libexec/awb-team-mcp.py',
      '--session',
      's1',
    ]);
  });

  it('拿不到回连 env 时只剩节点本地的 kwork_ssh / kwork_memory —— 不留必失败的工具', async () => {
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    const out = buildAwbCodexMcpServersConfig({ ...base, callbackEnv: null });
    expect(serversOf(out)).toEqual(['kwork_ssh', 'kwork_memory']);
  });

  it('kwork_memory 是节点上的记忆 bundle, --scope 跟提示词侧同一个分区键', async () => {
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    const out = buildAwbCodexMcpServersConfig({ ...base, callbackEnv: CALLBACK_ENV });
    expect(out['mcp_servers.kwork_memory.command']).toBe('node');
    expect(out['mcp_servers.kwork_memory.args']).toEqual([
      '--no-warnings',
      '/opt/awb/cc-mgr/kwork-memory.cjs',
      '--scope',
      'ssh:awb:awb://ws',
    ]);
    // 记忆读写不靠回连;带上坐标是给 session_search 回桌面搜本机聊天记录
    expect(out['mcp_servers.kwork_memory.env']).toEqual(CALLBACK_ENV);
  });

  it('拿不到回连 env 时 kwork_memory 不带 env, 记忆照常读写', async () => {
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    const out = buildAwbCodexMcpServersConfig({ ...base, callbackEnv: null });
    expect(out['mcp_servers.kwork_memory.args']).toBeDefined();
    expect(out['mcp_servers.kwork_memory.env']).toBeUndefined();
  });

  it('Maker Memory 关着时不下发 kwork_memory, 其余能力照旧', async () => {
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    const out = buildAwbCodexMcpServersConfig({
      ...base,
      memoryScopeKey: null,
      callbackEnv: CALLBACK_ENV,
    });
    const servers = serversOf(out);
    expect(servers).not.toContain('kwork_memory');
    expect(servers).toContain('kwork_browser');
    expect(servers).toContain('kwork_issue');
  });

  it('设置里关掉的桌面能力整个不出现', async () => {
    isProxyEnabledMock.mockImplementation((name: string) => name !== 'kwork_computer');
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    const servers = serversOf(
      buildAwbCodexMcpServersConfig({ ...base, callbackEnv: CALLBACK_ENV }),
    );
    expect(servers).not.toContain('kwork_computer');
    expect(servers).toContain('kwork_browser');
  });

  it('--session 跟的是本次会话 id, 不是写死的常量', async () => {
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    const a = buildAwbCodexMcpServersConfig({ ...base, sessionId: 'sess-a', callbackEnv: null });
    const b = buildAwbCodexMcpServersConfig({ ...base, sessionId: 'sess-b', callbackEnv: null });
    expect(a['mcp_servers.kwork_ssh.args']).toEqual([
      '/opt/awb/cc-mgr/kwork-ssh.cjs',
      '--session',
      'sess-a',
    ]);
    expect(b['mcp_servers.kwork_ssh.args']).toEqual([
      '/opt/awb/cc-mgr/kwork-ssh.cjs',
      '--session',
      'sess-b',
    ]);
  });
});

describe('resolveAwbCodexProxyActive', () => {
  it('codex_proxy_active=true 才算活着', async () => {
    rpcMock.mockResolvedValueOnce({ codex_proxy_active: true });
    const { resolveAwbCodexProxyActive } = await import('../codex-cc.js');
    await expect(resolveAwbCodexProxyActive()).resolves.toBe(true);
    expect(rpcMock).toHaveBeenCalledWith('agent_capabilities', { agent: 'codex' });
  });

  it('RPC 失败 fail-closed 为 false, 不抛出', async () => {
    rpcMock.mockRejectedValueOnce(new Error('node offline'));
    const { resolveAwbCodexProxyActive } = await import('../codex-cc.js');
    await expect(resolveAwbCodexProxyActive()).resolves.toBe(false);
  });
});

describe('openAwbCodexSession', () => {
  // remoteHostId 是裸会话值:AWB 项目 'awb',ssh:// 项目下面各用例覆盖成真实 host id。
  // 它一路进桌面能力 MCP 的 ctx,压错值会让记忆 scope key 与提示词侧分叉。
  const base = { remoteHostId: 'awb', makerMemoryEnabled: true };

  it.each([
    ['awb://myws', 'awb'],
    ['ssh://web-1/srv/app', 'web-1'],
  ])('%s: 令牌签出才下发 kwork_team', async (workingDir, remoteHostId) => {
    const { openAwbCodexSession } = await import('../codex-cc.js');
    const off = await openAwbCodexSession({ ...base, remoteHostId, sessionId: 'st1', workingDir });
    expect(off.config['mcp_servers.kwork_team.command']).toBeUndefined();

    attachSoloTeamToolsMock.mockResolvedValue(true);
    const on = await openAwbCodexSession({ ...base, remoteHostId, sessionId: 'st1', workingDir });
    expect(attachSoloTeamToolsMock).toHaveBeenLastCalledWith('st1');
    expect(on.config['mcp_servers.kwork_team.args']).toEqual([
      '/opt/awb/libexec/awb-team-mcp.py',
      '--session',
      'st1',
    ]);
  });

  it('awb:// 会话: 开回连桥并下发全套 MCP, 不追加 SSH 项目提示, 不发 ssh_target_set', async () => {
    const { openAwbCodexSession } = await import('../codex-cc.js');
    const out = await openAwbCodexSession({ ...base, sessionId: 's1', workingDir: 'awb://myws' });
    expect(openCallbackBridgeMock).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 's1' }),
    );
    expect(out.config['mcp_servers.kwork_ssh.args']).toEqual([
      '/opt/awb/cc-mgr/kwork-ssh.cjs',
      '--session',
      's1',
    ]);
    expect(out.config['mcp_servers.kwork_memory.args']).toEqual([
      '--no-warnings',
      '/opt/awb/cc-mgr/kwork-memory.cjs',
      '--scope',
      'ssh:awb:awb://myws',
    ]);
    expect(out.developerInstructionsAppend).toBe('');
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('回连桥起不来时会话照常起, 只是不下发桌面能力; 记忆不靠桌面, 照常可用', async () => {
    openCallbackBridgeMock.mockRejectedValueOnce(new Error('daemon too old'));
    const { openAwbCodexSession } = await import('../codex-cc.js');
    const out = await openAwbCodexSession({ ...base, sessionId: 's9', workingDir: 'awb://myws' });
    expect(serversOf(out.config)).toEqual(['kwork_ssh', 'kwork_memory']);
    expect(out.makerMemoryAvailable).toBe(true);
  });

  it('回连可用且 Maker Memory 开着时如实报告工具面已有 kwork_memory', async () => {
    const { openAwbCodexSession } = await import('../codex-cc.js');
    const out = await openAwbCodexSession({ ...base, sessionId: 's10', workingDir: 'awb://myws' });
    expect(serversOf(out.config)).toContain('kwork_memory');
    expect(out.makerMemoryAvailable).toBe(true);
  });

  it('Maker Memory 关着时报 false —— 与提示词侧同一个归一值', async () => {
    const { openAwbCodexSession } = await import('../codex-cc.js');
    const out = await openAwbCodexSession({
      ...base,
      sessionId: 's11',
      workingDir: 'awb://myws',
      makerMemoryEnabled: false,
    });
    expect(serversOf(out.config)).not.toContain('kwork_memory');
    expect(out.makerMemoryAvailable).toBe(false);
  });

  it('同一 sessionId 重开先收掉上一条桥', async () => {
    const { openAwbCodexSession } = await import('../codex-cc.js');
    await openAwbCodexSession({ ...base, sessionId: 'dup', workingDir: 'awb://myws' });
    expect(disposeBridgeMock).not.toHaveBeenCalled();
    await openAwbCodexSession({ ...base, sessionId: 'dup', workingDir: 'awb://myws' });
    expect(disposeBridgeMock).toHaveBeenCalledTimes(1);
  });

  it('不下发任何 Codex 子代理配置 —— 智能调配由 Server 统一负责', async () => {
    // AWB 的 codex app-server 跑在 Server,桌面注入的 multi_agent_mode_hint_text 会盖掉
    // Server 那份模型清单提示(见 awb_node/session/codex_host.py)。桌面这份 config 只装
    // MCP 与工作区相关键,不带任何 agents.* / multi_agent_* 覆写。
    const { openAwbCodexSession } = await import('../codex-cc.js');
    const out = await openAwbCodexSession({ ...base, sessionId: 'g1', workingDir: 'awb://myws' });
    expect(
      Object.keys(out.config).some(
        (k) => k.startsWith('agents.') || k.includes('multi_agent'),
      ),
    ).toBe(false);
  });

  it('closeAwbCodexCallbackBridge 同时收桥与进程内 MCP 实例', async () => {
    const { openAwbCodexSession, closeAwbCodexCallbackBridge } = await import('../codex-cc.js');
    await openAwbCodexSession({ ...base, sessionId: 'bye', workingDir: 'awb://myws' });
    closeAwbCodexCallbackBridge('bye');
    expect(disposeBridgeMock).toHaveBeenCalledTimes(1);
    expect(disposeProxySessionMock).toHaveBeenCalledWith('bye');
  });

  it('ssh:// 项目: 绑定 ssh_target_set 并追加 codex 口径的项目提示', async () => {
    const { openAwbCodexSession } = await import('../codex-cc.js');
    const out = await openAwbCodexSession({
      ...base,
      sessionId: 's2',
      workingDir: 'ssh://box/srv/app',
      remoteHostId: 'box',
    });
    expect(rpcMock).toHaveBeenCalledWith('ssh_target_set', {
      session_id: 's2',
      host: 'box',
      cwd: '/srv/app',
    });
    const note = out.developerInstructionsAppend;
    expect(note).toContain('box');
    expect(note).toContain('/srv/app');
    expect(note).toContain('ssh_read');
    // codex 的工具面是 shell / apply_patch —— 照抄 Claude 的工具名会指挥模型
    // 去调一个它根本没有的工具。
    expect(note).toContain('shell');
    expect(note).toContain('apply_patch');
    expect(note).not.toMatch(/Read \/ Write \/ Edit/);
    expect(note).not.toContain('Glob');
  });

  it('ssh:// 项目同样拿到回连型 MCP —— 桌面能力与工作目录形态无关', async () => {
    const { openAwbCodexSession } = await import('../codex-cc.js');
    const out = await openAwbCodexSession({
      ...base,
      sessionId: 's4',
      workingDir: 'ssh://box/srv/app',
      remoteHostId: 'box',
    });
    const servers = serversOf(out.config);
    for (const name of ALL_CALLBACK_SERVERS) expect(servers).toContain(name);
    // SSH 项目的记忆分区键带 ssh 主机 id, 与提示词侧 resolveMemoryScopeKey 同一个值。
    expect(out.config['mcp_servers.kwork_memory.args']).toEqual([
      '--no-warnings',
      '/opt/awb/cc-mgr/kwork-memory.cjs',
      '--scope',
      'ssh:box:ssh://box/srv/app',
    ]);
    // 会话身份要原样递到闸门:remoteHostId 被压成 'awb' 时,按 workdir 分区的工具
    // (kwork_memory)算出的 scope key 会与提示词侧分叉,记忆读写落两个库。
    // 这里钉的是「传下去了没有」;两侧 key 是否真的一致由
    // mcp-integrations/__tests__/desktopMcpProxy.test.ts 钉。
    for (const call of isProxyEnabledMock.mock.calls) {
      expect(call[1]).toMatchObject({ agentKind: 'codex', remoteHostId: 'box' });
    }
  });

  it('SSH 关闭时项目提示同步撤回工具承诺，仍明确区分远程文件与临时目录', async () => {
    const { openAwbCodexSession } = await import('../codex-cc.js');
    isPluginEnabled.mockReturnValue(false);
    const out = await openAwbCodexSession({
      ...base, sessionId: 'ssh-disabled', workingDir: 'ssh://box/srv/app', remoteHostId: 'box',
    });
    expect(serversOf(out.config)).not.toContain('kwork_ssh');
    expect(out.developerInstructionsAppend).toContain('关闭「SSH 远程命令」');
    expect(out.developerInstructionsAppend).not.toContain('这些工具已经默认指向');
    expect(out.developerInstructionsAppend).toContain('临时目录');
  });

  // 拆解走 awbProfile 的 parseSshProjectWorkingDir 正本。手抄版不去尾斜杠、也不拒
  // host='awb',两条都会静默走错:前者把带斜杠的目录写进 ssh_target,后者去绑一台
  // 根本不存在的 ssh 主机,还给模型一段「文件在远程主机上」的假提示。
  it('ssh:// 拆解去尾斜杠; host 为 awb 时不当 SSH 项目', async () => {
    const { openAwbCodexSession } = await import('../codex-cc.js');
    const trailing = await openAwbCodexSession({
      ...base,
      sessionId: 's5',
      workingDir: 'ssh://box/srv/app/',
      remoteHostId: 'box',
    });
    expect(rpcMock).toHaveBeenCalledWith('ssh_target_set', {
      session_id: 's5',
      host: 'box',
      cwd: '/srv/app',
    });
    expect(trailing.developerInstructionsAppend).toContain('/srv/app 目录下');

    rpcMock.mockClear();
    const awbHost = await openAwbCodexSession({
      ...base,
      sessionId: 's6',
      workingDir: 'ssh://awb/srv/app',
    });
    expect(rpcMock).not.toHaveBeenCalled();
    expect(awbHost.developerInstructionsAppend).toBe('');
  });

  it('ssh_target_set 失败不影响会话: 照常返回 config 与提示', async () => {
    rpcMock.mockRejectedValueOnce(new Error('rpc down'));
    const { openAwbCodexSession } = await import('../codex-cc.js');
    const out = await openAwbCodexSession({
      ...base,
      sessionId: 's3',
      workingDir: 'ssh://box/srv/app',
      remoteHostId: 'box',
    });
    expect(out.config['mcp_servers.kwork_ssh.args']).toContain('s3');
    expect(out.developerInstructionsAppend).not.toBe('');
  });
});


describe('remote custom HTTP MCP delivery', () => {
  it.each(['awb://ws', 'ssh://box/srv/app'])('%s: includes authenticated HTTP even without the desktop callback', async (workingDir) => {
    customProviders.current = [new CustomMcpProvider({
      id: 'custom_ones', name: 'ONES', transport: 'http', url: 'https://example.test/mcp',
      headers: { 'X-Api-Key': 'test-key' },
    }, () => 'test-token')];
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    const out = buildAwbCodexMcpServersConfig({ sessionId: 'http', workingDir,
      remoteHostId: workingDir.startsWith('ssh:') ? 'box' : 'awb',
      memoryScopeKey: null, soloTeam: false, callbackEnv: null });
    expect(out['mcp_servers.custom_ones.url']).toBe('https://example.test/mcp');
    expect(out['mcp_servers.custom_ones.http_headers']).toEqual({
      'X-Api-Key': 'test-key', Authorization: 'Bearer test-token',
    });
    expect(out['mcp_servers.custom_ones.command']).toBeUndefined();
    expectEveryServerHasTransport(out);
  });
});


it('explains skipped SSE tools and reads edits on the next remote session', async () => {
  const { openAwbCodexSession } = await import('../codex-cc.js');
  customProviders.current = [new CustomMcpProvider({ id: 'custom_sse', name: 'SSE', transport: 'sse', url: 'https://example.test/sse' }, () => null)];
  const opts = { sessionId: 'sse', workingDir: 'awb://ws', remoteHostId: 'awb', makerMemoryEnabled: false };
  const sse = await openAwbCodexSession(opts);
  expect(serversOf(sse.config)).not.toContain('custom_sse');
  expect(sse.developerInstructionsAppend).toContain('custom_sse');
  expect(sse.developerInstructionsAppend).toContain('Codex 引擎不支持');
  customProviders.current = [new CustomMcpProvider({ id: 'custom_sse', name: 'HTTP', transport: 'http', url: 'https://example.test/http' }, () => null)];
  const http = await openAwbCodexSession(opts);
  expect(http.config['mcp_servers.custom_sse.url']).toBe('https://example.test/http');
  expect(http.developerInstructionsAppend).not.toContain('custom_sse');
  customProviders.current = [];
  expect(serversOf((await openAwbCodexSession(opts)).config)).not.toContain('custom_sse');
});
