/**
 * desktopMcpProxy.test.ts —— 节点透传落回桌面执行的闸门与转发语义。
 *
 * 三条不变量:
 *   1. 五项可选工具仅供给给启动时开启的会话，已有会话使用启动时的清单。
 *   2. 工具面来自桌面 provider 本身, 不是这里另写的一份 schema。
 *   3. 会话结束要收掉实例, 否则浏览器标签页的会话归属会一直挂着。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../logger.js', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

const orcaRole = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('../../localDb/orcaTeamStore.js', () => ({
  readSessionOrcaVendorOptions: vi.fn(async () => orcaRole.current),
}));

import {
  KWORK_ISSUE_MCP_SERVER,
  CALLBACK_MCP_SERVERS,
} from '@cindy/maker-cc-manager';
import { buildMemoryScopeKey } from '@cindy/maker-core';
import { createXdtHelperMcpServer, type LiziMcpSessionContext } from '@cindy/mcps';

import {
  disposeDesktopMcpProxySession,
  handleDesktopMcpProxy,
  isDesktopMcpProxyEnabled,
  setDesktopMcpProxyCollabGate,
  setDesktopMcpProxySessionServers,
  desktopMcpProxySessionHasServer,
  setDesktopMcpProxyProviderResolver,
  setProxyableCustomMcpIds,
} from '../desktopMcpProxy.js';

/** 一个最小的能力 provider 替身:工具面与调用都真的走 MCP。 */
function buildProvider(opts: {
  enabled: () => boolean;
  onCall?: (arg: string) => string;
  name?: string;
}) {
  const instances: McpServer[] = [];
  const seenContexts: Array<{
    sessionId?: string;
    workingDir?: string;
    agentKind?: string;
    remoteHostId?: string;
  }> = [];
  return {
    instances,
    seenContexts,
    provider: {
      name: opts.name ?? 'kwork_browser',
      isEnabled: () => opts.enabled(),
      toClaudeSdkConfig: (ctx: {
        sessionId?: string;
        workingDir?: string;
        agentKind?: string;
        remoteHostId?: string;
      }) => {
        seenContexts.push({
          sessionId: ctx.sessionId,
          workingDir: ctx.workingDir,
          agentKind: ctx.agentKind,
          remoteHostId: ctx.remoteHostId,
        });
        const server = new McpServer({ name: opts.name ?? 'kwork_browser', version: '1.0.0' });
        server.tool('call_tool', '调用具体工具', { name: z.string() }, async ({ name }) => ({
          content: [{ type: 'text' as const, text: opts.onCall?.(name) ?? `called:${name}` }],
        }));
        instances.push(server);
        return { type: 'sdk', name: opts.name ?? 'kwork_browser', instance: server };
      },
    },
  };
}

beforeEach(() => {
  setDesktopMcpProxyProviderResolver(() => undefined);
  setProxyableCustomMcpIds(() => new Set());
  setDesktopMcpProxyCollabGate(() => false);
  orcaRole.current = {};
  for (const id of ['s-1', 's-2', 's-3', 's-long', 's-5', 's-hang', 's-6', 's-orca-role', 's-orca-caller']) {
    setDesktopMcpProxySessionServers(id, ['kwork_browser', 'kwork_host', 'kwork_orca']);
  }
});

describe('handleDesktopMcpProxy', () => {
  it('转发 tools/list,工具表来自桌面 provider', async () => {
    const { provider } = buildProvider({ enabled: () => true });
    setDesktopMcpProxyProviderResolver(() => provider as never);

    const result = await handleDesktopMcpProxy(
      { sessionId: 's-1', server: 'kwork_browser', op: 'listTools' },
      { workingDir: 'awb://demo', agentKind: 'claude-code', remoteHostId: 'awb' },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('unreachable');
    const payload = result.payload as { tools: Array<{ name: string }> };
    expect(payload.tools.map((t) => t.name)).toEqual(['call_tool']);
    disposeDesktopMcpProxySession('s-1');
  });

  it('转发 tools/call 并回传桌面的执行结果', async () => {
    const { provider, seenContexts } = buildProvider({
      enabled: () => true,
      onCall: (name) => `ran:${name}`,
    });
    setDesktopMcpProxyProviderResolver(() => provider as never);

    const result = await handleDesktopMcpProxy(
      {
        sessionId: 's-2',
        server: 'kwork_browser',
        op: 'callTool',
        params: { name: 'call_tool', arguments: { name: 'browser_navigate' } },
      },
      { workingDir: 'awb://demo', agentKind: 'claude-code', remoteHostId: 'awb' },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('unreachable');
    const payload = result.payload as { content: Array<{ text: string }> };
    expect(payload.content[0]?.text).toBe('ran:browser_navigate');
    // provider 拿到的是本会话的 ctx —— 浏览器 backend 靠它决定标签页归属。
    expect(seenContexts[0]).toEqual({
      sessionId: 's-2',
      workingDir: 'awb://demo',
      agentKind: 'claude-code',
      remoteHostId: 'awb',
    });
    disposeDesktopMcpProxySession('s-2');
  });

  it('长调用不会被 SDK 客户端默认的 60s 超时切断', async () => {
    let finish: (text: string) => void = () => undefined;
    const provider = {
      name: 'kwork_host',
      isEnabled: () => true,
      toClaudeSdkConfig: () => {
        const server = new McpServer({ name: 'kwork_host', version: '1.0.0' });
        server.tool('host_exec', 'run', {}, async () => ({
          content: [{ type: 'text' as const, text: await new Promise<string>((r) => (finish = r)) }],
        }));
        return { type: 'sdk', name: 'kwork_host', instance: server };
      },
    };
    setDesktopMcpProxyProviderResolver(() => provider as never);
    vi.useFakeTimers();
    try {
      const pending = handleDesktopMcpProxy(
        { sessionId: 's-long', server: 'kwork_host', op: 'callTool', params: { name: 'host_exec' } },
        { workingDir: 'awb://demo', agentKind: 'claude-code', remoteHostId: 'awb' },
      );
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      finish('done');
      const result = await pending;
      expect(result.ok).toBe(true);
    } finally {
      vi.useRealTimers();
      disposeDesktopMcpProxySession('s-long');
    }
  });

  it('浏览器中途关闭后，已有会话继续使用启动时的工具', async () => {
    let enabled = true;
    const { provider } = buildProvider({ enabled: () => enabled });
    setDesktopMcpProxyProviderResolver(() => provider as never);

    const first = await handleDesktopMcpProxy(
      { sessionId: 's-3', server: 'kwork_browser', op: 'listTools' },
      { workingDir: 'awb://demo', agentKind: 'claude-code', remoteHostId: 'awb' },
    );
    expect(first.ok).toBe(true);

    enabled = false;
    const second = await handleDesktopMcpProxy(
      { sessionId: 's-3', server: 'kwork_browser', op: 'listTools' },
      { workingDir: 'awb://demo', agentKind: 'claude-code', remoteHostId: 'awb' },
    );
    expect(second.ok).toBe(true);
    disposeDesktopMcpProxySession('s-3');
    expect(desktopMcpProxySessionHasServer('s-3', 'kwork_browser')).toBeUndefined();
  });

  it('kwork_computer 与浏览器走同一条路,按各自的 provider 解析', async () => {
    const browser = buildProvider({ enabled: () => true, onCall: () => 'browser' });
    const computer = buildProvider({
      enabled: () => true,
      onCall: () => 'computer',
      name: 'kwork_computer',
    });
    setDesktopMcpProxyProviderResolver((name) =>
      (name === 'kwork_computer' ? computer.provider : browser.provider) as never,
    );

    const result = await handleDesktopMcpProxy(
      {
        sessionId: 's-8',
        server: 'kwork_computer',
        op: 'callTool',
        params: { name: 'call_tool', arguments: { name: 'computer_click' } },
      },
      { workingDir: 'awb://demo', agentKind: 'claude-code', remoteHostId: 'awb' },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('unreachable');
    const payload = result.payload as { content: Array<{ text: string }> };
    expect(payload.content[0]?.text).toBe('computer');
    // 两项能力各自一份实例, 不互相顶掉。
    expect(computer.instances).toHaveLength(1);
    expect(browser.instances).toHaveLength(0);
    disposeDesktopMcpProxySession('s-8');
  });

  it('电脑自动化关着时的话术指向它自己的开关', async () => {
    const computer = buildProvider({ enabled: () => false, name: 'kwork_computer' });
    setDesktopMcpProxyProviderResolver(() => computer.provider as never);

    const result = await handleDesktopMcpProxy(
      { sessionId: 's-9', server: 'kwork_computer', op: 'listTools' },
      { workingDir: 'awb://demo', agentKind: 'claude-code', remoteHostId: 'awb' },
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.errorCode).toBe('CAPABILITY_DISABLED');
    expect(result.message).toContain('自动操作电脑');
  });

  it('白名单之外的 server 一律拒绝', async () => {
    const { provider } = buildProvider({ enabled: () => true });
    setDesktopMcpProxyProviderResolver(() => provider as never);

    const result = await handleDesktopMcpProxy(
      { sessionId: 's-4', server: 'cindy_feishu_bot', op: 'listTools' },
      { workingDir: 'awb://demo', agentKind: 'claude-code', remoteHostId: 'awb' },
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.errorCode).toBe('HOST_NOT_READY');
  });

  it('provider 没注册时报 HOST_NOT_READY,不抛', async () => {
    const result = await handleDesktopMcpProxy(
      { sessionId: 's-5', server: 'kwork_browser', op: 'listTools' },
      { workingDir: 'awb://demo', agentKind: 'claude-code', remoteHostId: 'awb' },
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.errorCode).toBe('HOST_NOT_READY');
  });

  it('connect 挂起时 listTools 短超时返回 HOST_NOT_READY,不把会话卡死', async () => {
    setDesktopMcpProxyProviderResolver(
      () =>
        ({
          name: 'kwork_browser',
          isEnabled: () => true,
          toClaudeSdkConfig: () => ({
            type: 'sdk',
            name: 'kwork_browser',
            instance: { connect: () => new Promise(() => undefined) },
          }),
        }) as never,
    );

    const started = Date.now();
    const result = await handleDesktopMcpProxy(
      { sessionId: 's-hang', server: 'kwork_browser', op: 'listTools' },
      { workingDir: 'awb://demo', agentKind: 'claude-code', remoteHostId: 'awb', listToolsTimeoutMs: 40 },
    );
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.errorCode).toBe('HOST_NOT_READY');
    expect(result.message).toContain('timed out after 40ms');
    disposeDesktopMcpProxySession('s-hang');
  });

  it('同一会话复用实例,会话结束后重建', async () => {
    const { provider, instances } = buildProvider({ enabled: () => true });
    setDesktopMcpProxyProviderResolver(() => provider as never);

    const call = () =>
      handleDesktopMcpProxy(
        { sessionId: 's-6', server: 'kwork_browser', op: 'listTools' },
        { workingDir: 'awb://demo', agentKind: 'claude-code', remoteHostId: 'awb' },
      );
    await call();
    await call();
    expect(instances).toHaveLength(1);

    disposeDesktopMcpProxySession('s-6');
    setDesktopMcpProxySessionServers('s-6', ['kwork_browser']);
    await call();
    expect(instances).toHaveLength(2);
    disposeDesktopMcpProxySession('s-6');
  });
});

describe('AWB / SSH 会话的异步提问经透传落回桌面', () => {
  it.each([
    ['awb://demo', 'awb'],
    ['ssh://dev-box/srv/app', 'dev-box'],
  ])('%s 的根代理调用带上会话实例与根代理身份,桌面登记提问', async (workingDir, remoteHostId) => {
    const ask = vi.fn((_ctx: LiziMcpSessionContext, _questions: unknown) => 'async-question:1');
    const provider = {
      name: 'kwork_helper',
      toClaudeSdkConfig: (ctx: LiziMcpSessionContext) => ({
        type: 'sdk',
        name: 'kwork_helper',
        instance: createXdtHelperMcpServer({ askUserQuestionAsync: ask }, {
          agentKind: 'claude-code',
          workingDir: ctx.workingDir,
          ...(ctx.getSessionContext ? { getSessionContext: ctx.getSessionContext } : {}),
          sessionId: ctx.sessionId,
        }),
      }),
    };
    setDesktopMcpProxyProviderResolver(() => provider as never);
    const identity = {
      workingDir, agentKind: 'claude-code', remoteHostId,
      sessionInstanceId: 'instance-9', rootCallerAttested: true,
    };
    const listed = await handleDesktopMcpProxy(
      { sessionId: 's-async', server: 'kwork_helper', op: 'listTools' },
      identity,
    );
    if (!listed.ok) throw new Error('listTools failed');
    expect((listed.payload as { tools: Array<{ name: string }> }).tools.map((t) => t.name))
      .toContain('ask_user_question_async');
    const result = await handleDesktopMcpProxy(
      {
        sessionId: 's-async',
        server: 'kwork_helper',
        op: 'callTool',
        params: { name: 'ask_user_question_async', arguments: { questions: [{ question: 'Which scope?' }] } },
      },
      identity,
    );
    if (!result.ok) throw new Error('callTool failed');
    const text = (result.payload as { content: Array<{ text: string }> }).content[0]?.text ?? '';
    expect(JSON.parse(text)).toEqual({ ok: true, request_id: 'async-question:1', status: 'pending' });
    expect(ask).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 's-async', sessionInstanceId: 'instance-9', remoteHostId,
        mcpCallerKind: 'root', mcpCallerAttested: true,
      }),
      [{ question: 'Which scope?' }],
    );
    disposeDesktopMcpProxySession('s-async');
  });

  it('没有根代理保证的调用方拿不到提问卡', async () => {
    const ask = vi.fn(() => 'never');
    const provider = {
      name: 'kwork_helper',
      toClaudeSdkConfig: (ctx: LiziMcpSessionContext) => ({
        type: 'sdk',
        name: 'kwork_helper',
        instance: createXdtHelperMcpServer({ askUserQuestionAsync: ask }, {
          agentKind: 'claude-code',
          workingDir: ctx.workingDir,
          ...(ctx.getSessionContext ? { getSessionContext: ctx.getSessionContext } : {}),
        }),
      }),
    };
    setDesktopMcpProxyProviderResolver(() => provider as never);
    const result = await handleDesktopMcpProxy(
      {
        sessionId: 's-noroot',
        server: 'kwork_helper',
        op: 'callTool',
        params: { name: 'ask_user_question_async', arguments: { questions: [{ question: 'Q?' }] } },
      },
      { workingDir: 'awb://demo', agentKind: 'claude-code', remoteHostId: 'awb', sessionInstanceId: 'i' },
    );
    if (!result.ok) throw new Error('callTool failed');
    const text = (result.payload as { content: Array<{ text: string }> }).content[0]?.text ?? '';
    expect(JSON.parse(text).errorCode).toBe('ROOT_REQUIRED');
    expect(ask).not.toHaveBeenCalled();
    disposeDesktopMcpProxySession('s-noroot');
  });
});

describe('isDesktopMcpProxyEnabled', () => {
  it.each(['claude-code', 'codex'].flatMap((agentKind) =>
    ['awb://demo', 'ssh://web-1/srv/app'].flatMap((workingDir) =>
      ['kwork_browser', 'kwork_docs', 'kwork_host', 'kwork_orca', 'orca_worker_bridge']
        .map((server) => ({ agentKind, workingDir, server })),
    ),
  ))('$agentKind $workingDir $server:供给冻结，关闭不影响旧会话，开启不改变未供给的会话', async ({ agentKind, workingDir, server }) => {
    const sessionId = 'policy-session';
    const nextSessionId = 'policy-next';
    const identity = { agentKind, workingDir, remoteHostId: 'awb' };
    let enabled = true;
    const { provider } = buildProvider({ enabled: () => enabled, name: server });
    setDesktopMcpProxyProviderResolver(() => provider as never);
    setDesktopMcpProxyCollabGate(() => enabled);
    const offer = (id: string) => setDesktopMcpProxySessionServers(id,
      isDesktopMcpProxyEnabled(server, { sessionId: id, ...identity }) ? [server] : []);
    const list = (id: string) => handleDesktopMcpProxy({ sessionId: id, server, op: 'listTools' }, identity);
    try {
      offer(sessionId);
      enabled = false;
      offer(nextSessionId);
      expect((await list(sessionId)).ok).toBe(true);
      expect((await list(nextSessionId)).ok).toBe(false);
      enabled = true;
      expect((await list(nextSessionId)).ok).toBe(false);
      disposeDesktopMcpProxySession(nextSessionId);
      offer(nextSessionId);
      expect((await list(nextSessionId)).ok).toBe(true);
    } finally {
      disposeDesktopMcpProxySession(sessionId);
      disposeDesktopMcpProxySession(nextSessionId);
    }
  });

  it('按 provider 闸门决定要不要给会话注入 bundle', () => {
    let enabled = false;
    const { provider } = buildProvider({ enabled: () => enabled });
    setDesktopMcpProxyProviderResolver(() => provider as never);

    const args = { sessionId: 's-7', workingDir: 'awb://demo', agentKind: 'claude-code', remoteHostId: 'awb' };
    expect(isDesktopMcpProxyEnabled('kwork_browser', args)).toBe(false);
    enabled = true;
    expect(isDesktopMcpProxyEnabled('kwork_browser', args)).toBe(true);
  });

  it('provider 未注册 / server 不在白名单时为 false', () => {
    expect(isDesktopMcpProxyEnabled('kwork_browser', { sessionId: 's', workingDir: '', agentKind: 'claude-code', remoteHostId: undefined })).toBe(false);
    const { provider } = buildProvider({ enabled: () => true });
    setDesktopMcpProxyProviderResolver(() => provider as never);
    expect(isDesktopMcpProxyEnabled('cindy_feishu_bot', { sessionId: 's', workingDir: '', agentKind: 'claude-code', remoteHostId: undefined })).toBe(false);
  });

  /**
   * 两份名单必须同进同退, 否则是**静默死壳**:CALLBACK_MCP_SERVERS 决定 daemon
   * 给不给节点侧空壳注回连坐标、空壳自己认不认这个 --server 名; PROXYABLE_SERVERS
   * 决定桌面收到请求后放不放行。只加前者 → 节点上起了个工具面, 每次调用被桌面
   * 拒掉; 只加后者 → 桌面白等, 节点根本没这个 server。
   *
   * kwork_issue 是唯一的例外: 它是节点侧 bundle 自己转发确认卡, 不走
   * provider 透传, 所以在回连名单里但不在桌面白名单里。
   */
  it('回连名单与桌面透传白名单同进同退(kwork_issue 除外)', () => {
    const { provider } = buildProvider({ enabled: () => true });
    setDesktopMcpProxyProviderResolver(() => provider as never);
    setDesktopMcpProxyCollabGate(() => true);
    for (const server of CALLBACK_MCP_SERVERS) {
      if (server === KWORK_ISSUE_MCP_SERVER) continue;
      expect(
        isDesktopMcpProxyEnabled(server, { sessionId: 's', workingDir: '', agentKind: 'claude-code', remoteHostId: undefined }),
        `${server} 在 CALLBACK_MCP_SERVERS 里但不在 PROXYABLE_SERVERS 里`,
      ).toBe(true);
    }
  });

  /**
   * 用户自定义的本机 MCP(未来的 stdio 类型)不在写死的 7 个内置名字里,靠
   * setProxyableCustomMcpIds 注入的动态集合放行 —— 不注入时(默认空集)不影响
   * 内置能力的现有行为,注入后未登记的名字依然被拒。
   */
  it('自定义 MCP id 经 setProxyableCustomMcpIds 动态放行,未注册的仍被拒', () => {
    const { provider } = buildProvider({ enabled: () => true, name: 'blender' });
    setDesktopMcpProxyProviderResolver((name) => (name === 'blender' ? (provider as never) : undefined));
    const args = { sessionId: 's', workingDir: '', agentKind: 'claude-code', remoteHostId: undefined };

    expect(isDesktopMcpProxyEnabled('blender', args)).toBe(false);

    setProxyableCustomMcpIds(() => new Set(['blender']));
    expect(isDesktopMcpProxyEnabled('blender', args)).toBe(true);
    expect(isDesktopMcpProxyEnabled('other-user-mcp', args)).toBe(false);
  });
});

/**
 * 记忆 scope key 两侧同源。
 *
 * agent 启动注入 rules + MEMORY.md 索引时算的是
 * `buildMemoryScopeKey(opts.workingDir, opts.remoteHostId)`
 * (claude-code/index.ts、codex/index.ts);而 kwork_memory 的工具调用算的是
 * `buildMemoryScopeKey(ctx.workingDir, ctx.remoteHostId)`(lizi-mcps 的 withStore)。
 * 两边必须逐字相同 —— 目录名对完整 key 取 sha256(memory/storage.ts),不同就是
 * 两个库:模型开场读到的记忆和它写进去的记忆再也碰不到面,且全程无报错。
 *
 * 这条曾经真的坏过:ctx 把 remoteHostId 压成 'awb',于是 SSH 项目的工具侧算出
 * `ssh:awb:ssh://…`、提示词侧算出 `ssh:<host>:ssh://…`。窄判 review 抓不住,
 * 只有把两侧的 key 摆在一起断言才会红。
 */
describe('记忆 scope key 与提示词侧同源', () => {
  const cases: Array<{
    label: string;
    workingDir: string;
    remoteHostId: string | undefined;
    agentKind: string;
  }> = [
    { label: 'AWB 项目', workingDir: 'awb://default', remoteHostId: 'awb', agentKind: 'claude-code' },
    {
      label: 'SSH 项目',
      workingDir: 'ssh://labhost/home/dev/app',
      remoteHostId: 'labhost',
      agentKind: 'codex',
    },
    {
      // isAwbBackedSession 对 `awb://` 工作目录在 remoteHostId 缺省时同样成立,
      // 所以这个组合是可达的 —— 此时提示词侧的 key 是裸 workingDir。
      label: 'AWB 项目但引擎未带 remoteHostId',
      workingDir: 'awb://default',
      remoteHostId: undefined,
      agentKind: 'codex',
    },
  ];

  for (const c of cases) {
    it(`${c.label}:工具侧与 agent 侧算出同一个 key`, async () => {
      const { provider, seenContexts } = buildProvider({ enabled: () => true });
      setDesktopMcpProxyProviderResolver(() => provider as never);

      const sessionId = `scope-${c.label}`;
      setDesktopMcpProxySessionServers(sessionId, ['kwork_browser']);
      const result = await handleDesktopMcpProxy(
        { sessionId, server: 'kwork_browser', op: 'listTools' },
        { workingDir: c.workingDir, agentKind: c.agentKind, remoteHostId: c.remoteHostId },
      );
      expect(result.ok).toBe(true);

      const ctx = seenContexts[0];
      expect(ctx).toBeDefined();
      // agent 侧:startSession 里那一行。
      const agentSideKey = buildMemoryScopeKey(c.workingDir, c.remoteHostId);
      // 工具侧:lizi-mcps withStore 拿 ctx 现算的那一行。
      const toolSideKey = buildMemoryScopeKey(ctx!.workingDir!, ctx!.remoteHostId);
      expect(toolSideKey).toBe(agentSideKey);
      expect(ctx!.agentKind).toBe(c.agentKind);

      disposeDesktopMcpProxySession(sessionId);
    });
  }
});

/**
 * 协同(Orca)经透传给 AWB 会话用:开关看用户级 collab,身份每次调用现读库
 * (start_team 之后同一会话会从无角色变成 Lead),根代理证明不跨调用者类别复用。
 */
describe('协同 server 透传', () => {
  /** 工具在调用时经 getSessionContext 读身份 —— 与真实 kwork_orca 的读法一致。 */
  function buildOrcaProvider() {
    let built = 0;
    return {
      builtCount: () => built,
      provider: {
        name: 'kwork_orca',
        isEnabled: () => true,
        toClaudeSdkConfig: (ctx: LiziMcpSessionContext) => {
          built += 1;
          const server = new McpServer({ name: 'kwork_orca', version: '1.0.0' });
          server.tool('whoami', 'who', {}, async () => {
            const live = ctx.getSessionContext?.() ?? ctx;
            return {
              content: [{
                type: 'text' as const,
                text: JSON.stringify({ role: live.vendorOptions?.orcaRole ?? null, root: live.mcpCallerAttested === true }),
              }],
            };
          });
          return { type: 'sdk', name: 'kwork_orca', instance: server };
        },
      },
    };
  }

  async function whoami(sessionId: string, rootCallerAttested: boolean) {
    const result = await handleDesktopMcpProxy(
      { sessionId, server: 'kwork_orca', op: 'callTool', params: { name: 'whoami', arguments: {} } },
      {
        workingDir: 'awb://demo',
        agentKind: 'codex',
        remoteHostId: 'awb',
        ...(rootCallerAttested ? { rootCallerAttested: true } : {}),
      },
    );
    if (!result.ok) throw new Error(result.message);
    const payload = result.payload as { content: Array<{ text: string }> };
    return JSON.parse(payload.content[0]!.text) as { role: string | null; root: boolean };
  }

  it('collab 关着时不注入、调用被拒;打开后两个 server 都放行', async () => {
    const { provider } = buildOrcaProvider();
    setDesktopMcpProxyProviderResolver(() => provider as never);
    const args = { sessionId: 's-orca-gate', workingDir: 'ssh://web-1/srv/app', agentKind: 'claude-code', remoteHostId: 'awb' };

    expect(isDesktopMcpProxyEnabled('kwork_orca', args)).toBe(false);
    const denied = await handleDesktopMcpProxy({ sessionId: 's-orca-gate', server: 'kwork_orca', op: 'listTools' }, args);
    expect(denied.ok).toBe(false);
    if (denied.ok) throw new Error('unreachable');
    expect(denied.errorCode).toBe('CAPABILITY_DISABLED');
    expect(denied.message).toContain('协同模式');

    setDesktopMcpProxyCollabGate(() => true);
    expect(isDesktopMcpProxyEnabled('kwork_orca', args)).toBe(true);
    expect(isDesktopMcpProxyEnabled('orca_worker_bridge', args)).toBe(true);
  });

  it('身份每次调用现读:start_team 之后同一个实例看到 Lead', async () => {
    setDesktopMcpProxyCollabGate(() => true);
    const { provider, builtCount } = buildOrcaProvider();
    setDesktopMcpProxyProviderResolver(() => provider as never);
    try {
      expect((await whoami('s-orca-role', true)).role).toBeNull();
      orcaRole.current = { orcaRole: 'lead', orcaLeadSessionId: 's-orca-role' };
      expect((await whoami('s-orca-role', true)).role).toBe('lead');
      expect(builtCount()).toBe(1);
    } finally {
      disposeDesktopMcpProxySession('s-orca-role');
    }
  });

  it('根代理与未证明的调用各用各的实例,证明不会被借走', async () => {
    setDesktopMcpProxyCollabGate(() => true);
    const { provider, builtCount } = buildOrcaProvider();
    setDesktopMcpProxyProviderResolver(() => provider as never);
    try {
      expect((await whoami('s-orca-caller', true)).root).toBe(true);
      expect((await whoami('s-orca-caller', false)).root).toBe(false);
      expect((await whoami('s-orca-caller', true)).root).toBe(true);
      expect(builtCount()).toBe(2);
    } finally {
      disposeDesktopMcpProxySession('s-orca-caller');
    }
  });
});
