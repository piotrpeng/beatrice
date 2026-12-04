/**
 * kwork_memory 经真 MCP Client 连接:工具全部顶层暴露,没有 list_tools / call_tool
 * 外壳;调用直接按工具名走,参数拼错在 SDK 层就被拒。
 */

import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createKworkMemoryMcpServer } from '../kwork_memoryMcpServer.js';

async function connect(withSessionSearch: boolean) {
  const getStore = vi.fn(async () => ({ list: vi.fn(async () => []) }));
  const server = createKworkMemoryMcpServer({
    getManager: () => ({ isEnabled: () => true, getStore }) as never,
    workdir: '/repo',
    ...(withSessionSearch ? { searchSessions: async () => [] } : {}),
  });
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'memory-test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
  return { client, getStore, close: () => client.close() };
}

describe('kwork_memory MCP server', () => {
  it('exposes every memory tool top-level with a strict schema', async () => {
    const { client, close } = await connect(true);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'memory_consolidate',
      'memory_delete',
      'memory_list',
      'memory_read',
      'memory_review',
      'memory_search',
      'memory_write',
      'session_search',
    ]);
    for (const tool of tools) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.description).toContain('MAKER_MEMORY_NOT_READY');
    }
    await close();
  });

  it('omits session_search when the host has no chat-history index', async () => {
    const { client, close } = await connect(false);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).not.toContain('session_search');
    await close();
  });

  it('calls a tool by its own name and rejects misspelled fields', async () => {
    const { client, getStore, close } = await connect(false);
    const listed = await client.callTool({ name: 'memory_list', arguments: {} });
    expect(listed.isError).toBeFalsy();
    expect(getStore).toHaveBeenCalledWith('/repo');

    const bad = await client.callTool({ name: 'memory_read', arguments: { fileName: 'x.md' } });
    expect(bad.isError).toBe(true);
    expect((bad.content as Array<{ text: string }>)[0].text).toContain('Input validation error');
    await close();
  });
});
