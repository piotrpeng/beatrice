// Modified by the Kwork project.
import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { createXdtHelperMcpServer } from '../lizi_xdtHelperMcpServer.js';
import { CAPABILITIES, findCapability, listCapabilityIndex } from '../xdt-helper/capabilities.js';
import type { LiziMcpLogger } from '../types.js';

/**
 * get_capabilities 的行为契约测试。
 *
 * 此前只有 toolErrorTelemetry.test.ts 覆盖了它的 schema / 遥测,没有任何测试校验
 * 「能力索引与按 key 查询」这条真正被模型走的路径 —— 新增或改名 capability 时,
 * 索引缺项、detail 为空、UNKNOWN_KEY 的 available 列表过期都不会被发现。
 */

const sessionCtx = {
  agentKind: 'claude-code' as const,
  workingDir: '/tmp',
  sessionId: 'sess-capabilities',
};

function makeLogger(): LiziMcpLogger {
  return { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

async function connect(server: McpServer) {
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'capabilities-test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
  return {
    client,
    cleanup: async () => {
      await client.close();
      await server.close();
    },
  };
}

/** call_tool 的返回体是 JSON 文本块,取出来解析。 */
function parsePayload(result: unknown): Record<string, unknown> {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
  const first = content?.[0];
  if (!first || first.type !== 'text' || !first.text) {
    throw new Error('tool result has no text content');
  }
  return JSON.parse(first.text) as Record<string, unknown>;
}

describe('capabilities data source', () => {
  it('每条 capability 的 key / title / oneLiner / detail 都非空', () => {
    expect(CAPABILITIES.length).toBeGreaterThan(0);
    for (const entry of CAPABILITIES) {
      expect(entry.key.trim()).not.toBe('');
      expect(entry.title.trim()).not.toBe('');
      expect(entry.oneLiner.trim()).not.toBe('');
      expect(entry.detail.trim()).not.toBe('');
    }
  });

  it('key 不重复', () => {
    const keys = CAPABILITIES.map((c) => c.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('listCapabilityIndex 只暴露索引字段,不带 detail', () => {
    for (const item of listCapabilityIndex()) {
      expect(Object.keys(item).sort()).toEqual(['key', 'oneLiner', 'title']);
    }
  });

  it('about-cindy 讲 Kwork 身份,不推销上游 Cindy 的官网与仓库', () => {
    const entry = findCapability('about-cindy');
    expect(entry).toBeDefined();
    expect(entry!.detail).toContain('Kwork');
    // 上游的开源仓库 / 分区域官网 / 定价页对 Kwork 用户都不成立,给出去就是导错。
    expect(entry!.detail).not.toContain('github.com/makecindy/cindy');
    expect(entry!.detail).not.toContain('cindy.cn');
    expect(entry!.detail).not.toContain('cindy.app');
  });

  it('产品模式下藏掉的功能不出现在清单里', () => {
    const keys = CAPABILITIES.map((c) => c.key);
    for (const hidden of [
      'feishu-integration',
      'mobile-takeover',
      'jira',
      'confluence',
      'google-sheets',
      'ai-art',
      'skillhub',
    ]) {
      expect(keys).not.toContain(hidden);
    }
  });

  it('协同模式在清单里, 用户说"协同模式"时模型能查到 start_team', () => {
    const entry = CAPABILITIES.find((c) => c.key === 'collab-mode');
    expect(entry?.detail).toContain('start_team');
    expect(entry?.detail).toContain('kwork_orca');
  });

  it('Kwork 独有的运行形态有独立 bucket', () => {
    const keys = CAPABILITIES.map((c) => c.key);
    expect(keys).toContain('awb-workspace');
    expect(keys).toContain('desktop-passthrough');
    expect(keys).toContain('operator-isolation');
    // SSH 项目同样是 Server 侧工作区,漏掉这条模型就会说"我跑在你另一台机器上"。
    expect(findCapability('awb-workspace')!.detail).toContain('ssh://');
  });

  it('session-handoff 写明 send_to_session 发给已有任务时 target_session_id 必传, 省略即静默新建 (#4884)', () => {
    const entry = findCapability('session-handoff');
    expect(entry).toBeDefined();
    expect(entry!.detail).toContain('target_session_id 必传');
    expect(entry!.detail).toContain('list_sessions');
    expect(entry!.detail).toContain('wake_kind=created');
    // jump 撞忙已改为入队,旧的「本工具不排队」说法会误导 skill 自己 retry/backoff。
    expect(entry!.detail).not.toContain('本工具不排队');
    expect(entry!.detail).toContain('wake_kind=queued');
  });
});

describe('get_capabilities tool', () => {
  // 帮助文档原先只接给设置页帮助助手,Agent 被问「归档的任务在哪」时只能编造入口。
  it('scope=help 先返回目录再按 key 返回整篇;宿主未注入时明确不可用', async () => {
    const productHelpDocs = [{ id: 'sidebar', title: 'Sidebar', summary: 'Find sessions.', content: 'Status — active / archived / all.' }];
    const call = async (server: McpServer, args: Record<string, unknown>) => {
      const h = await connect(server);
      try {
        return parsePayload(await h.client.callTool({ name: 'call_tool', arguments: { name: 'get_capabilities', args } }));
      } finally { await h.cleanup(); }
    };
    const make = () => createXdtHelperMcpServer({ logger: makeLogger(), productHelpDocs }, sessionCtx);

    expect(await call(make(), { scope: 'help' })).toMatchObject({ ok: true, docs: [{ key: 'sidebar', title: 'Sidebar', summary: 'Find sessions.' }] });
    expect(await call(make(), { scope: 'help', key: 'sidebar' })).toMatchObject({ ok: true, doc: { key: 'sidebar', content: 'Status — active / archived / all.' } });
    expect(await call(make(), { scope: 'help', key: 'nope' })).toMatchObject({ ok: false, errorCode: 'UNKNOWN_KEY', data: { available: ['sidebar'] } });
    expect(await call(createXdtHelperMcpServer({ logger: makeLogger() }, sessionCtx), { scope: 'help' })).toMatchObject({ ok: false, errorCode: 'HELP_UNAVAILABLE' });
  });

  it('不传 key 时返回包含 about-cindy 的索引', async () => {
    const h = await connect(createXdtHelperMcpServer({ logger: makeLogger() }, sessionCtx));
    try {
      const payload = parsePayload(
        await h.client.callTool({
          name: 'call_tool',
          arguments: { name: 'get_capabilities', args: {} },
        }),
      );

      expect(payload.ok).toBe(true);
      const caps = payload.capabilities as Array<{ key: string; detail?: unknown }>;
      expect(caps.map((c) => c.key)).toContain('about-cindy');
      // 索引不应该带 detail —— 否则渐进式发现省 token 的意义就没了。
      expect(caps.every((c) => c.detail === undefined)).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  it('传 key=about-cindy 时返回 ok 与非空 detail', async () => {
    const h = await connect(createXdtHelperMcpServer({ logger: makeLogger() }, sessionCtx));
    try {
      const payload = parsePayload(
        await h.client.callTool({
          name: 'call_tool',
          arguments: { name: 'get_capabilities', args: { key: 'about-cindy' } },
        }),
      );

      expect(payload.ok).toBe(true);
      const capability = payload.capability as { key: string; detail: string };
      expect(capability.key).toBe('about-cindy');
      expect(capability.detail.trim().length).toBeGreaterThan(0);
    } finally {
      await h.cleanup();
    }
  });

  it('未知 key 返回 UNKNOWN_KEY,且 available 列表与当前清单同步', async () => {
    const h = await connect(createXdtHelperMcpServer({ logger: makeLogger() }, sessionCtx));
    try {
      const payload = parsePayload(
        await h.client.callTool({
          name: 'call_tool',
          arguments: { name: 'get_capabilities', args: { key: 'no-such-capability' } },
        }),
      );

      expect(payload.ok).toBe(false);
      expect(payload.errorCode).toBe('UNKNOWN_KEY');
      const data = payload.data as { requested: string; available: string[] };
      expect(data.requested).toBe('no-such-capability');
      expect(data.available).toContain('about-cindy');
      expect(data.available).toEqual(CAPABILITIES.map((c) => c.key));
    } finally {
      await h.cleanup();
    }
  });
});

/**
 * 引擎中立性:这份清单是模型回答"你是谁 / 能做什么"的事实源, 说错了就是当着用户
 * 的面否认一个真实存在的功能。
 *
 * 历史教训:摘掉 Codex 那阵子, 这里被改成「只提供 Claude 一种 agent 引擎」「后端
 * runner 会直接拒绝非 Claude 的引擎」;Codex 装回来之后没人回头改, 于是 codex 会话
 * 跑着的同时, 模型被自己的能力清单告知 Codex 不存在。下次再摘/装引擎, 这条会红。
 */
describe('能力清单不得断言某个引擎不存在', () => {
  const ALL_TEXT = CAPABILITIES.map((c) => `${c.title} ${c.oneLiner} ${c.detail}`).join('\n');

  it.each([
    ['只有 Claude'],
    ['固定是 Claude'],
    ['Claude 一档'],
    ['拒绝非 Claude'],
    ['没有引擎切换'],
    ['只提供 Claude'],
  ])('不出现「%s」这类否认性措辞', (phrase) => {
    expect(ALL_TEXT).not.toContain(phrase);
  });

  it('agent-switching 条目同时讲清两个引擎', () => {
    const entry = findCapability('agent-switching');
    expect(entry).toBeDefined();
    const text = `${entry!.oneLiner} ${entry!.detail}`;
    expect(text).toContain('Claude');
    expect(text).toContain('Codex');
  });
});
