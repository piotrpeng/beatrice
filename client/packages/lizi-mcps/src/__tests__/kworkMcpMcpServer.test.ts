/**
 * kwork_mcp server 单测 —— 4 个顶层工具(list/add/update/remove)的契约与
 * payload 整形,host CRUD/校验实现用一份内存态假 CustomMcpManagementDeps 顶替
 * (真实实现是 apps/desktop 的 custom-mcp-store.ts,本包不重新实现校验逻辑,
 * 所以这里只需要验证 server 这一层的错误码映射与 afterMutate 调用时机)。
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';

import { createKworkMcpManagementMcpServer } from '../kwork_mcpMcpServer.js';
import type { CustomMcpConfigLike, CustomMcpManagementDeps } from '../types.js';

const HTTP_CONFIG: CustomMcpConfigLike = {
  id: 'mytools',
  name: 'My Tools',
  transport: 'http',
  url: 'https://example.com/mcp',
  headers: {},
};

const STDIO_CONFIG: CustomMcpConfigLike = {
  id: 'blender',
  name: 'Blender',
  transport: 'stdio',
  command: 'uvx',
  args: ['blender-mcp'],
  env: {},
};

/** 内存态假实现 —— 只顶替 apps/desktop custom-mcp-store.ts,不复刻它的全部校验规则。 */
function makeDeps(initial: CustomMcpConfigLike[] = []) {
  const store = new Map(initial.map((c) => [c.id, c]));
  const afterMutate = vi.fn(async () => ({ codexMcpRefreshed: true }));
  const deps: CustomMcpManagementDeps = {
    list: async () => [...store.values()],
    get: async (id) => store.get(id) ?? null,
    exists: async (id) => store.has(id),
    validate: (config, reservedIds) => {
      const c = config as Record<string, unknown>;
      if (typeof c.id !== 'string' || !c.id) return { ok: false, message: 'id required' };
      if (reservedIds.includes(c.id)) {
        return { ok: false, message: `id '${c.id}' is reserved by a builtin MCP server` };
      }
      if (typeof c.name !== 'string' || !c.name) return { ok: false, message: 'name required' };
      return { ok: true };
    },
    reservedIds: () => ['kwork_host', 'kwork_memory'],
    create: async (config) => {
      store.set(config.id, config);
      return config;
    },
    update: async (id, config) => {
      if (!store.has(id)) return null;
      const updated = { ...config, id };
      store.set(id, updated);
      return updated;
    },
    remove: async (id) => {
      store.delete(id);
    },
    afterMutate,
  };
  return { deps, store, afterMutate };
}

async function connect(deps: CustomMcpManagementDeps) {
  const server = createKworkMcpManagementMcpServer(deps);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'kwork-mcp-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

function parse(result: unknown): Record<string, unknown> {
  const [block] = (result as { content: Array<{ type: string; text?: string }> }).content;
  if (!block || block.type !== 'text' || !block.text) {
    throw new Error('Expected first MCP content block to be text');
  }
  return JSON.parse(block.text) as Record<string, unknown>;
}

describe('kwork_mcp MCP server', () => {
  it('4 个工具是顶层工具, 不套 list_tools / call_tool 外壳', async () => {
    const { deps } = makeDeps();
    const client = await connect(deps);
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'add_custom_mcp',
      'list_custom_mcp',
      'remove_custom_mcp',
      'update_custom_mcp',
    ]);
  });

  describe('list_custom_mcp', () => {
    it('返回当前全部配置', async () => {
      const { deps } = makeDeps([HTTP_CONFIG, STDIO_CONFIG]);
      const client = await connect(deps);
      const res = await client.callTool({ name: 'list_custom_mcp', arguments: {} });
      expect(parse(res)).toEqual({ ok: true, servers: [HTTP_CONFIG, STDIO_CONFIG] });
    });

    it('空库返回空数组', async () => {
      const { deps } = makeDeps();
      const client = await connect(deps);
      const res = await client.callTool({ name: 'list_custom_mcp', arguments: {} });
      expect(parse(res)).toEqual({ ok: true, servers: [] });
    });
  });

  describe('add_custom_mcp', () => {
    it('成功新增, 调用 afterMutate, 附带生效说明', async () => {
      const { deps, store, afterMutate } = makeDeps();
      const client = await connect(deps);
      const res = await client.callTool({ name: 'add_custom_mcp', arguments: { ...HTTP_CONFIG } });
      expect(parse(res)).toEqual({
        ok: true,
        ...HTTP_CONFIG,
        codexMcpRefreshed: true,
        note: '已保存。新建或重启的 Agent 会话使用新配置。',
      });
      expect(store.get('mytools')).toEqual(HTTP_CONFIG);
      expect(afterMutate).toHaveBeenCalledTimes(1);
    });

    it('id 已存在 → ALREADY_EXISTS, 不调用 afterMutate', async () => {
      const { deps, afterMutate } = makeDeps([HTTP_CONFIG]);
      const client = await connect(deps);
      const res = await client.callTool({ name: 'add_custom_mcp', arguments: { ...HTTP_CONFIG } });
      expect(res.isError).toBe(true);
      expect(parse(res)).toMatchObject({ ok: false, errorCode: 'ALREADY_EXISTS' });
      expect(afterMutate).not.toHaveBeenCalled();
    });

    it('校验不过(撞内置保留名) → INVALID_PARAMS, 不调用 afterMutate', async () => {
      const { deps, afterMutate } = makeDeps();
      const client = await connect(deps);
      const res = await client.callTool({
        name: 'add_custom_mcp',
        arguments: { ...HTTP_CONFIG, id: 'kwork_host' },
      });
      expect(res.isError).toBe(true);
      expect(parse(res)).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
      expect(afterMutate).not.toHaveBeenCalled();
    });
  });

  describe('update_custom_mcp', () => {
    it('成功整体替换, 调用 afterMutate, 附带生效说明', async () => {
      const { deps, store, afterMutate } = makeDeps([HTTP_CONFIG]);
      const client = await connect(deps);
      const updatedConfig = { ...HTTP_CONFIG, name: 'My Tools v2' };
      const res = await client.callTool({ name: 'update_custom_mcp', arguments: updatedConfig });
      expect(parse(res)).toEqual({
        ok: true,
        ...updatedConfig,
        codexMcpRefreshed: true,
        note: '已保存。新建或重启的 Agent 会话使用新配置。',
      });
      expect(store.get('mytools')).toEqual(updatedConfig);
      expect(afterMutate).toHaveBeenCalledTimes(1);
    });

    it('目标 id 不存在 → NOT_FOUND, 不调用 afterMutate', async () => {
      const { deps, afterMutate } = makeDeps();
      const client = await connect(deps);
      const res = await client.callTool({
        name: 'update_custom_mcp',
        arguments: { ...HTTP_CONFIG },
      });
      expect(res.isError).toBe(true);
      expect(parse(res)).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
      expect(afterMutate).not.toHaveBeenCalled();
    });

    it('校验不过 → INVALID_PARAMS, 不调用 update/afterMutate', async () => {
      const { deps, afterMutate } = makeDeps([HTTP_CONFIG]);
      const client = await connect(deps);
      const res = await client.callTool({
        name: 'update_custom_mcp',
        arguments: { ...HTTP_CONFIG, name: '' },
      });
      expect(res.isError).toBe(true);
      expect(parse(res)).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
      expect(afterMutate).not.toHaveBeenCalled();
    });
  });

  describe('remove_custom_mcp', () => {
    it('成功删除, 调用 afterMutate', async () => {
      const { deps, store, afterMutate } = makeDeps([HTTP_CONFIG]);
      const client = await connect(deps);
      const res = await client.callTool({
        name: 'remove_custom_mcp',
        arguments: { id: 'mytools' },
      });
      expect(parse(res)).toEqual({ ok: true, id: 'mytools', removed: true, codexMcpRefreshed: true, note: '已保存。新建或重启的 Agent 会话使用新配置。' });
      expect(store.has('mytools')).toBe(false);
      expect(afterMutate).toHaveBeenCalledTimes(1);
    });

    it('幂等: 删除不存在的 id 仍然成功, 照常调用 afterMutate', async () => {
      const { deps, afterMutate } = makeDeps();
      const client = await connect(deps);
      const res1 = await client.callTool({
        name: 'remove_custom_mcp',
        arguments: { id: 'never-existed' },
      });
      const res2 = await client.callTool({
        name: 'remove_custom_mcp',
        arguments: { id: 'never-existed' },
      });
      expect(parse(res1)).toEqual({ ok: true, id: 'never-existed', removed: true, codexMcpRefreshed: true, note: '已保存。新建或重启的 Agent 会话使用新配置。' });
      expect(parse(res2)).toEqual({ ok: true, id: 'never-existed', removed: true, codexMcpRefreshed: true, note: '已保存。新建或重启的 Agent 会话使用新配置。' });
      expect(afterMutate).toHaveBeenCalledTimes(2);
    });
  });
});


it('reports deferred refresh and SSE support instead of promising immediate Codex availability', async () => {
  const { deps, afterMutate } = makeDeps();
  afterMutate.mockResolvedValue({ codexMcpRefreshed: false });
  const client = await connect(deps);
  const result = parse(await client.callTool({name: 'add_custom_mcp', arguments: {...HTTP_CONFIG, transport: 'sse'}}));
  expect(result.codexMcpRefreshed).toBe(false);
  expect(result.note).toContain('当前任务结束');
  expect(result.note).toContain('Codex 不支持');
  await client.close();
});
