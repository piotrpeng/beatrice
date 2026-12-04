/**
 * `openAwbCcQueryFactory` —— Claude 自己的 AWB 会话入口。
 *
 * Codex 的对等函数 `openAwbCodexSession` 早有 `awb://` / `ssh://` 双覆盖，Claude 这侧
 * 一直是零测试。这里按同一口径钉住四件事，两种前缀各走一遍：
 *   1. 交给 daemon 的 cwd 是 Server 上的真实绝对路径，不是桌面口径的逻辑路径
 *   2. `ssh://` 项目要绑 ssh_target、要注入「文件在远程主机上」的系统提示；
 *      `awb://` 工作区两样都不做
 *   3. 桌面的鉴权 env 一个都不能过去（AWB 的网关配置在 Server 容器里）
 *   4. kwork_ssh 按用户默认开关注入，kwork_issue 无条件注入
 *   5. kwork_team（Solo 以用户本人身份操作团队空间）只在控制面签出令牌时挂；
 *      开关刚打开时旧 daemon query 补不上，要强制重起
 *
 * 只 mock 网络与 Electron 侧，路径解析用真实实现（同 awb-workspace-path.test.ts）。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../awb/chatTransport.js', () => ({ ensureAwbServerSession: vi.fn(async () => 'sess-server') }));

const rpc = vi.fn();
const openAwbCcManagerSession = vi.fn();
const isPluginEnabled = vi.fn(() => true);
vi.mock('../plugins/index.js', () => ({
  createPluginRegistry: () => ({ isEnabled: isPluginEnabled }),
}));

vi.mock('../../awb/store.js', () => ({
  readAwbSessionCredentials: () => ({
    nodeUrl: 'http://node.example',
    nodeAccessToken: 'token-1',
    nodeId: 'node-1',
    operator: 'marcus',
  }),
  // resolveAwbWorkspacePath 的缓存按凭证代际作废;这里不测换号,
  // 固定代际就够,不然 awb-cc.ts 调用它会因为 mock 缺这个导出直接炸。
  readAwbCredentialsGeneration: () => 0,
}));

vi.mock('../../awb/controlPlane.js', () => ({
  createAwbNodeClient: () => ({ rpc }),
}));

vi.mock('../../awb/fsBridge.js', async () => {
  const profile = await vi.importActual<typeof import('../../../shared/awbProfile.js')>(
    '../../../shared/awbProfile.js',
  );
  return {
    parseAwbWorkdir: profile.parseAwbWorkdir,
    parseAwbWorkdirParts: profile.parseAwbWorkdirParts,
    awbEnsureWorkspaceNamed: vi.fn(async () => ({ name: 'ok' })),
    awbListPlugins: vi.fn(async () => ({ plugins: [] })),
  };
});

vi.mock('../../awb/ccBridge.js', () => ({ openAwbCcManagerSession }));
vi.mock('../../awb/modelCatalogSnapshot.js', () => ({ recordAwbModelCatalog: vi.fn() }));
const isProxyEnabled = vi.fn(() => false);
const setSessionServers = vi.fn();
vi.mock('../../mcp-integrations/desktopMcpProxy.js', () => ({
  setDesktopMcpProxySessionServers: setSessionServers,
  disposeDesktopMcpProxySession: vi.fn(),
  handleDesktopMcpProxy: vi.fn(),
  isDesktopMcpProxyEnabled: isProxyEnabled,
}));
const appliedServers = new Map<string, string[]>();
vi.mock('../awb-cc-mcp-servers.js', () => ({
  readAwbCcMcpServers: (id: string) => appliedServers.get(id),
  writeAwbCcMcpServers: (id: string, servers: string[]) => appliedServers.set(id, servers),
}));
const attachSoloTeamTools = vi.fn();
vi.mock('../../awb/soloTeam.js', () => ({
  KWORK_TEAM_MCP_SERVER: 'kwork_team',
  KWORK_TEAM_MCP_COMMAND: 'python3',
  kworkTeamMcpArgs: (id: string) => ['/opt/awb/libexec/awb-team-mcp.py', '--session', id],
  attachSoloTeamTools,
}));
const attachImageTool = vi.fn();
vi.mock('../../awb/imageTool.js', () => ({
  KWORK_IMAGE_MCP_SERVER: 'kwork_image',
  KWORK_IMAGE_MCP_COMMAND: 'python3',
  attachImageTool,
}));
const soloTeamMounted = new Set<string>();
vi.mock('../awb-cc-solo-team-mounted.js', () => ({
  wasAwbCcSoloTeamMounted: (id: string) => soloTeamMounted.has(id),
  writeAwbCcSoloTeamMounted: (id: string, v: boolean) =>
    v ? soloTeamMounted.add(id) : soloTeamMounted.delete(id),
}));
const appliedModels = new Map<string, string>();
vi.mock('../awb-cc-applied-model.js', () => ({
  readAwbCcAppliedModel: (id: string) => appliedModels.get(id) ?? null,
  writeAwbCcAppliedModel: (id: string, model: string) => appliedModels.set(id, model),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

type StartParams = {
  cwd?: string;
  env?: Record<string, string>;
  systemPrompt?: unknown;
  mcpServers?: Record<string, unknown>;
};

function rpcRouter(workspacePath: string) {
  return async (method: string) => {
    if (method === 'workspace_get') return { path: workspacePath };
    if (method === 'agent_capabilities') return { claude_bin: '/usr/bin/claude' };
    if (method === 'model_list') return { models: [] };
    if (method === 'ssh_target_set') return { ok: true };
    return {};
  };
}

async function openSession(
  cwd: string,
  workspacePath: string,
  // 裸会话 remoteHostId:AWB 项目 'awb',ssh:// 项目是真实 host id。它一路进桌面
  // 能力 MCP 的 ctx,压错值会让记忆 scope key 与提示词侧分叉。
  remoteHostId: string | undefined = 'awb',
  model = 'claude-opus-4-6',
  attached = false,
): Promise<StartParams> {
  rpc.mockImplementation(rpcRouter(workspacePath));
  openAwbCcManagerSession.mockImplementation(async (opts) => {
    opts.onSessionResolved(attached);
    return {
    remoteQuery: {},
    dispose: vi.fn(async () => {}),
    };
  });
  const { openAwbCcQueryFactory } = await import('../awb-cc.js');
  await openAwbCcQueryFactory({
    sessionId: 'sess-1',
    remoteHostId,
    startParams: {
      cwd,
      model,
      env: {
        // 桌面鉴权:一个都不能过去
        ANTHROPIC_API_KEY: 'sk-desktop',
        CLAUDE_CODE_OAUTH_TOKEN: 'oauth-desktop',
        ANTHROPIC_BASE_URL: 'http://desktop.invalid',
        CLAUDE_CONFIG_DIR: '/home/dev/.claude',
        // 非鉴权的 host 策略:必须留下
        CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
      },
      systemPrompt: 'BASE PROMPT',
    },
  });
  return openAwbCcManagerSession.mock.calls.at(-1)?.[0]?.startParams as StartParams;
}

beforeEach(() => {
  rpc.mockReset();
  openAwbCcManagerSession.mockReset();
  isPluginEnabled.mockReset().mockReturnValue(true);
  appliedModels.clear();
  appliedServers.clear();
  appliedServers.set('sess-1', []);
  isProxyEnabled.mockReset().mockReturnValue(false);
  setSessionServers.mockClear();
  soloTeamMounted.clear();
  attachSoloTeamTools.mockReset().mockResolvedValue(false);
  attachImageTool.mockReset().mockResolvedValue(null);
});

describe('openAwbCcQueryFactory', () => {
  it.each(['awb://myws', 'ssh://web-1/srv/app'])('%s: 关闭的能力不供给，重新启动按最新开关供给', async (cwd) => {
    const servers = ['kwork_browser', 'kwork_docs', 'kwork_host', 'kwork_orca', 'orca_worker_bridge'];
    const path = cwd.startsWith('ssh://')
      ? '/data/operators/marcus/workspaces/ssh-web-1-srv-app'
      : '/data/operators/marcus/workspaces/myws';
    const disabled = await openSession(cwd, path);
    for (const server of servers) expect(disabled.mcpServers).not.toHaveProperty(server);
    expect(setSessionServers).toHaveBeenLastCalledWith('sess-1', []);
    isProxyEnabled.mockReturnValue(true);
    const enabled = await openSession(cwd, path);
    for (const server of servers) expect(enabled.mcpServers).toHaveProperty(server);
    expect(appliedServers.get('sess-1')).toEqual(expect.arrayContaining(servers));
    expect(setSessionServers).toHaveBeenLastCalledWith('sess-1', appliedServers.get('sess-1'));
  });

  it('桌面重连旧 daemon 时恢复旧供给，不受最新开关影响', async () => {
    appliedServers.set('sess-1', ['kwork_docs', 'kwork_orca']);
    await openSession('awb://myws', '/data/operators/marcus/workspaces/myws', 'awb', 'claude-opus-4-6', true);
    expect(setSessionServers).toHaveBeenLastCalledWith('sess-1', ['kwork_docs', 'kwork_orca']);
    expect(appliedServers.get('sess-1')).toEqual(['kwork_docs', 'kwork_orca']);
  });

  it('缺少旧供给记录时先重启 daemon，使供给与代理一致', async () => {
    appliedServers.clear();
    await openSession('awb://myws', '/data/operators/marcus/workspaces/myws');
    expect(openAwbCcManagerSession.mock.calls.at(-1)?.[0].forceFreshQuery).toBe(true);
    expect(appliedServers.get('sess-1')).toEqual([]);
  });
  it('awb:// 工作区:cwd 换成 Server 真实路径,不绑 ssh_target、不加远程主机提示', async () => {
    const startParams = await openSession(
      'awb://myws',
      '/data/operators/marcus/workspaces/myws',
    );

    expect(startParams.cwd).toBe('/data/operators/marcus/workspaces/myws');
    expect(rpc.mock.calls.map((c) => c[0])).not.toContain('ssh_target_set');
    expect(startParams.systemPrompt).toBe('BASE PROMPT');
  });

  it('ssh:// 项目:cwd 落到 scratch 工作区,绑 ssh_target,并注入远程主机提示', async () => {
    const startParams = await openSession(
      'ssh://web-1/srv/app',
      '/data/operators/marcus/workspaces/ssh-web-1-srv-app',
    );

    expect(startParams.cwd).toBe('/data/operators/marcus/workspaces/ssh-web-1-srv-app');
    const bind = rpc.mock.calls.find((c) => c[0] === 'ssh_target_set');
    expect(bind?.[1]).toEqual({ session_id: 'sess-1', host: 'web-1', cwd: '/srv/app' });
    // 提示必须说清「你自己的 Read/Write 改不到本项目文件」——这正是静默改错地方的来源
    expect(String(startParams.systemPrompt)).toContain('BASE PROMPT');
    expect(String(startParams.systemPrompt)).toContain('web-1');
    expect(String(startParams.systemPrompt)).toContain('kwork_ssh');
  });

  // 拆解走 awbProfile 的 parseSshProjectWorkingDir 正本。手抄版不去尾斜杠、也不拒
  // host='awb',两条都会静默走错:前者把带斜杠的目录写进 ssh_target,后者去绑一台
  // 根本不存在的 ssh 主机,还给模型一段「文件在远程主机上」的假提示。
  it('ssh:// 拆解去尾斜杠; host 为 awb 时不当 SSH 项目', async () => {
    const trailing = await openSession(
      'ssh://web-1/srv/app/',
      '/data/operators/marcus/workspaces/ssh-web-1-srv-app',
      'web-1',
    );
    expect(rpc.mock.calls.find((c) => c[0] === 'ssh_target_set')?.[1]).toEqual({
      session_id: 'sess-1',
      host: 'web-1',
      cwd: '/srv/app',
    });
    expect(String(trailing.systemPrompt)).toContain('/srv/app 目录下');

    rpc.mockClear();
    const awbHost = await openSession(
      'ssh://awb/srv/app',
      '/data/operators/marcus/workspaces/ssh-awb-srv-app',
    );
    expect(rpc.mock.calls.map((c) => c[0])).not.toContain('ssh_target_set');
    expect(awbHost.systemPrompt).toBe('BASE PROMPT');
  });

  it.each([
    ['awb://myws', '/data/operators/marcus/workspaces/myws', 'awb'],
    ['ssh://web-1/srv/app', '/data/operators/marcus/workspaces/ssh-web-1-srv-app', 'web-1'],
  ])('%s:拿到令牌才挂 kwork_team,条目静态 --session', async (cwd, path, host) => {
    const off = await openSession(cwd, path, host);
    expect(off.mcpServers).not.toHaveProperty('kwork_team');

    attachSoloTeamTools.mockResolvedValue(true);
    const on = await openSession(cwd, path, host);
    expect(attachSoloTeamTools).toHaveBeenLastCalledWith('sess-1');
    expect(on.mcpServers?.kwork_team).toEqual({
      type: 'stdio',
      command: 'python3',
      args: ['/opt/awb/libexec/awb-team-mcp.py', '--session', 'sess-1'],
    });
  });

  it.each([
    ['awb://myws', '/data/operators/marcus/workspaces/myws', 'awb'],
    ['ssh://web-1/srv/app', '/data/operators/marcus/workspaces/ssh-web-1-srv-app', 'web-1'],
  ])('%s:节点能出图才挂 kwork_image', async (cwd, path, host) => {
    const off = await openSession(cwd, path, host);
    expect(off.mcpServers).not.toHaveProperty('kwork_image');

    const args = ['/opt/awb/libexec/awb-image-mcp.py', '--session', 'sess_1'];
    attachImageTool.mockResolvedValue(args);
    const on = await openSession(cwd, path, host);
    expect(attachImageTool).toHaveBeenLastCalledWith('sess-1');
    expect(on.mcpServers?.kwork_image).toEqual({ type: 'stdio', command: 'python3', args });
  });

  it('kwork_team 开关刚打开:旧 query 补不上,强制 fresh;已挂过的接回不重起', async () => {
    attachSoloTeamTools.mockResolvedValue(true);
    await openSession('awb://myws', '/w/myws');
    expect(openAwbCcManagerSession.mock.calls.at(-1)?.[0].forceFreshQuery).toBe(true);

    await openSession('awb://myws', '/w/myws');
    expect(openAwbCcManagerSession.mock.calls.at(-1)?.[0].forceFreshQuery).toBeUndefined();
  });

  it('两种前缀都不把桌面鉴权 env 传给 daemon,非鉴权策略保留', async () => {
    for (const [cwd, path] of [
      ['awb://myws', '/data/operators/marcus/workspaces/myws'],
      ['ssh://web-1/srv/app', '/data/operators/marcus/workspaces/ssh-web-1-srv-app'],
    ] as const) {
      const startParams = await openSession(cwd, path);
      const env = startParams.env ?? {};
      for (const key of [
        'ANTHROPIC_API_KEY',
        'CLAUDE_CODE_OAUTH_TOKEN',
        'ANTHROPIC_BASE_URL',
        'CLAUDE_CONFIG_DIR',
      ]) {
        expect(env).not.toHaveProperty(key);
      }
      expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBe('1');
    }
  });

  it('两种前缀都注入 kwork_ssh 与 kwork_issue', async () => {
    for (const [cwd, path] of [
      ['awb://myws', '/data/operators/marcus/workspaces/myws'],
      ['ssh://web-1/srv/app', '/data/operators/marcus/workspaces/ssh-web-1-srv-app'],
    ] as const) {
      const startParams = await openSession(cwd, path);
      const servers = startParams.mcpServers ?? {};
      expect(Object.keys(servers)).toContain('kwork_ssh');
      expect(Object.keys(servers)).toContain('kwork_issue');
    }
  });

  it.each([
    ['awb://myws', '/data/operators/marcus/workspaces/myws'],
    ['ssh://web-1/srv/app', '/data/operators/marcus/workspaces/ssh-web-1-srv-app'],
  ])('%s: SSH 关闭后不注入，重新打开后恢复', async (cwd, path) => {
    isPluginEnabled.mockReturnValue(false);
    const disabled = await openSession(cwd, path);
    expect(disabled.mcpServers).not.toHaveProperty('kwork_ssh');
    expect(disabled.mcpServers).toHaveProperty('kwork_issue');
    expect(isPluginEnabled).toHaveBeenCalledWith('ssh');
    if (cwd.startsWith('ssh://')) {
      expect(disabled.systemPrompt).toContain('关闭「SSH 远程命令」');
      expect(disabled.systemPrompt).not.toContain('这些工具已经默认指向');
      expect(disabled.systemPrompt).toContain('临时目录');
    }

    isPluginEnabled.mockReturnValue(true);
    const enabled = await openSession(cwd, path);
    expect(enabled.mcpServers).toHaveProperty('kwork_ssh');
  });

  it('记忆开着时两种前缀都注入节点上的 kwork_memory, --scope 是提示词侧同一个分区键', async () => {
    for (const [cwd, path, remoteHostId, scope] of [
      ['awb://myws', '/data/operators/marcus/workspaces/myws', 'awb', 'ssh:awb:awb://myws'],
      [
        'ssh://web-1/srv/app',
        '/data/operators/marcus/workspaces/ssh-web-1-srv-app',
        'web-1',
        'ssh:web-1:ssh://web-1/srv/app',
      ],
    ] as const) {
      rpc.mockImplementation(rpcRouter(path));
      openAwbCcManagerSession.mockResolvedValue({ remoteQuery: {}, dispose: vi.fn(async () => {}) });
      const { openAwbCcQueryFactory } = await import('../awb-cc.js');
      await openAwbCcQueryFactory({
        sessionId: 'sess-mem',
        remoteHostId,
        makerMemoryEnabled: true,
        startParams: { cwd, model: 'claude-opus-4-6' },
      });
      const servers = (openAwbCcManagerSession.mock.calls.at(-1)?.[0]?.startParams as StartParams)
        .mcpServers ?? {};
      // 不是回连桌面的代理壳 —— 桌面关着也能读写
      expect(servers.kwork_memory).toEqual({
        type: 'stdio',
        command: 'node',
        args: ['--no-warnings', '/opt/awb/cc-mgr/kwork-memory.cjs', '--scope', scope],
      });
    }
  });

  it('记忆关着时不注入 kwork_memory', async () => {
    const startParams = await openSession('awb://myws', '/data/operators/marcus/workspaces/myws');
    expect(Object.keys(startParams.mcpServers ?? {})).not.toContain('kwork_memory');
  });

  it('用户自定义本机 MCP(stdio)被改写成代理 bundle 调用,不是原始命令直接交给执行节点', async () => {
    const { setAwbCustomStdioMcpIds } = await import('../awb-cc.js');
    setAwbCustomStdioMcpIds(() => ['blender']);
    try {
      const startParams = await openSession('awb://myws', '/data/operators/marcus/workspaces/myws');
      const entry = (startParams.mcpServers ?? {}).blender as
        | { type?: string; command?: string; args?: string[] }
        | undefined;
      expect(entry).toEqual({
        type: 'stdio',
        command: 'node',
        args: ['/opt/awb/cc-mgr/kwork-mcp-proxy.cjs', '--server', 'blender'],
      });
    } finally {
      // 不泄漏给同一个 test worker 里的其它用例。
      setAwbCustomStdioMcpIds(() => []);
    }
  });

  it('远程(http)自定义 MCP 原样交给 Server 上的引擎直连,不改写成回桌面的代理', async () => {
    const { setAwbCustomStdioMcpIds, openAwbCcQueryFactory } = await import('../awb-cc.js');
    setAwbCustomStdioMcpIds(() => ['blender']);
    try {
      rpc.mockImplementation(rpcRouter('/data/operators/marcus/workspaces/myws'));
      openAwbCcManagerSession.mockResolvedValue({ remoteQuery: {}, dispose: vi.fn(async () => {}) });
      const remote = { type: 'http', url: 'https://only-server.example/mcp', headers: { Authorization: 'Bearer t' } };
      await openAwbCcQueryFactory({
        sessionId: 'sess-http',
        remoteHostId: 'awb',
        startParams: {
          cwd: 'awb://myws',
          model: 'claude-opus-4-6',
          mcpServers: { shop: remote, blender: { type: 'stdio', command: 'uvx' } } as never,
        },
      });
      const servers = (openAwbCcManagerSession.mock.calls.at(-1)?.[0]?.startParams as StartParams)
        .mcpServers as Record<string, unknown>;
      expect(servers.shop).toEqual(remote);
      expect(servers.blender).toEqual({
        type: 'stdio',
        command: 'node',
        args: ['/opt/awb/cc-mgr/kwork-mcp-proxy.cjs', '--server', 'blender'],
      });
    } finally {
      setAwbCustomStdioMcpIds(() => []);
    }
  });

  it('重建标记 forceFreshQuery 原样透传到 ccBridge;缺省时不传 (保持 attach)', async () => {
    // 只传 true 的那条路是 rewind / invalid-resume 重建 —— ccBridge 据此 kill
    // 旧 daemon session 再 fresh start。缺省传 false / undefined 会让 ccBridge
    // 误判成「重建」,把 app 重启后接回活着的会话变成杀掉重起。
    rpc.mockImplementation(rpcRouter('/data/operators/marcus/workspaces/myws'));
    openAwbCcManagerSession.mockResolvedValue({
      remoteQuery: {},
      dispose: vi.fn(async () => {}),
    });
    const { openAwbCcQueryFactory } = await import('../awb-cc.js');
    const base = {
      sessionId: 'sess-1',
      remoteHostId: 'awb',
      startParams: { cwd: 'awb://myws', model: 'claude-opus-4-6' },
    };

    await openAwbCcQueryFactory({ ...base, forceFreshQuery: true });
    expect(openAwbCcManagerSession.mock.calls.at(-1)?.[0]).toHaveProperty(
      'forceFreshQuery',
      true,
    );

    await openAwbCcQueryFactory(base);
    expect(openAwbCcManagerSession.mock.calls.at(-1)?.[0]).not.toHaveProperty(
      'forceFreshQuery',
    );
  });

  describe.each([
    ['awb://', 'awb://myws', '/data/operators/marcus/workspaces/myws', 'awb'],
    ['ssh://', 'ssh://web-1/srv/app', '/data/operators/marcus/workspaces/ssh-web-1-srv-app', 'web-1'],
  ])('换模型后接回还活着的 daemon query(%s)', (_label, cwd, path, host) => {
    const lastCall = () => openAwbCcManagerSession.mock.calls.at(-1)?.[0] as { forceFreshQuery?: boolean };

    it('记录的启动模型与这次的不同 → 强制 fresh,并把记录更新成新模型', async () => {
      appliedModels.set('sess-1', 'claude-opus-4-6');
      await openSession(cwd, path, host, 'claude-sonnet-5-5');
      expect(lastCall().forceFreshQuery).toBe(true);
      expect(appliedModels.get('sess-1')).toBe('claude-sonnet-5-5');
    });

    it('记录的启动模型与这次相同 → 照旧 attach,不强制 fresh', async () => {
      appliedModels.set('sess-1', 'claude-opus-4-6');
      await openSession(cwd, path, host, 'claude-opus-4-6');
      expect(lastCall().forceFreshQuery).toBeUndefined();
    });

    it('没有记录(升级前起的会话)→ 不强制 fresh,并补记录', async () => {
      await openSession(cwd, path, host, 'claude-opus-4-6');
      expect(lastCall().forceFreshQuery).toBeUndefined();
      expect(appliedModels.get('sess-1')).toBe('claude-opus-4-6');
    });
  });
});
