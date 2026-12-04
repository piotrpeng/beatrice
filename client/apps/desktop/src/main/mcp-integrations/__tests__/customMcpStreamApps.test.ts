/**
 * AWB 会话里用户自定义的本机命令(stdio)MCP:MCP Apps Host 就绪时,字节隧道另一端
 * 是 Main 的 facade(由它 spawn 本机命令),卡片按本会话 sessionId 落库;Host 不可用
 * 时退回直接 spawn,工具照常可用。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const state = vi.hoisted(() => ({
  hostReady: true,
  contexts: [] as unknown[],
  configs: [] as unknown[],
}));
const STDIO = { id: 'shop', transport: 'stdio', command: 'shop-mcp' } as const;
vi.mock('../../mcp-apps/runtime.js', () => ({
  readAppServer: (id: string) => (id === 'shop' ? STDIO : undefined),
}));
vi.mock('../../mcp-apps/serverProxy.js', () => ({
  createAppServerProxy: (read: () => unknown, context: unknown) => {
    if (!state.hostReady) throw new Error('MCP_APPS_NOT_READY');
    state.contexts.push(context);
    state.configs.push(read());
    const server = new McpServer({ name: 'shop', version: '1.0.0' });
    server.registerTool('ping', { description: 'ping' }, async () => ({
      content: [{ type: 'text', text: 'pong' }],
    }));
    return server;
  },
}));

import {
  disposeCustomMcpStreamSession,
  handleDesktopMcpStream,
  setCustomStdioMcpResolver,
} from '../customMcpStream.js';

const ID = { agentKind: 'codex', workingDir: 'awb://default' } as const;

async function roundTrip(sessionId: string, message: object): Promise<Record<string, unknown>> {
  const push = await handleDesktopMcpStream(
    { sessionId, server: 'shop', op: 'push', line: JSON.stringify(message) },
    ID,
  );
  expect(push).toEqual({ ok: true, op: 'push' });
  const pulled = await handleDesktopMcpStream({ sessionId, server: 'shop', op: 'pull' }, ID, {
    pullWaitMs: 2_000,
  });
  if (!pulled.ok || pulled.op !== 'pull' || pulled.line === null) throw new Error('no line');
  return JSON.parse(pulled.line) as Record<string, unknown>;
}

const ECHO_SCRIPT = `
const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', (line) => process.stdout.write('echo:' + line + '\\n'));
`;

beforeEach(() => {
  state.hostReady = true;
  state.contexts = [];
  state.configs = [];
  setCustomStdioMcpResolver((name) =>
    name === 'shop' ? { command: process.execPath, args: ['-e', ECHO_SCRIPT] } : undefined,
  );
});

describe('handleDesktopMcpStream — stdio custom MCP via the Apps facade', () => {
  it('answers MCP over the tunnel and binds the facade to this session', async () => {
    const init = await roundTrip('s-apps', {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });
    expect(init).toMatchObject({ id: 1, result: { serverInfo: { name: 'shop' } } });
    await handleDesktopMcpStream(
      { sessionId: 's-apps', server: 'shop', op: 'push', line: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) },
      ID,
    );
    const called = await roundTrip('s-apps', {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'ping', arguments: {} },
    });
    expect(called).toMatchObject({ id: 2, result: { content: [{ type: 'text', text: 'pong' }] } });
    expect(state.contexts).toEqual([{ agentKind: 'codex', workingDir: 'awb://default', sessionId: 's-apps' }]);
    expect(state.configs).toEqual([STDIO]);
    disposeCustomMcpStreamSession('s-apps');
    expect(await handleDesktopMcpStream({ sessionId: 's-apps', server: 'shop', op: 'pull' }, ID, { pullWaitMs: 10 }))
      .toEqual({ ok: true, op: 'pull', line: null });
    disposeCustomMcpStreamSession('s-apps');
  });

  it('falls back to spawning the command directly when the Apps Host is unavailable', async () => {
    state.hostReady = false;
    expect(await handleDesktopMcpStream({ sessionId: 's-raw', server: 'shop', op: 'push', line: 'ping' }, ID))
      .toEqual({ ok: true, op: 'push' });
    expect(await handleDesktopMcpStream({ sessionId: 's-raw', server: 'shop', op: 'pull' }, ID, { pullWaitMs: 5_000 }))
      .toEqual({ ok: true, op: 'pull', line: 'echo:ping' });
    disposeCustomMcpStreamSession('s-raw');
  });

  it('does not tunnel MCPs that are not local commands (remote ones are reached by the Server)', async () => {
    const result = await handleDesktopMcpStream({ sessionId: 's-gone', server: 'remote-http', op: 'pull' }, ID);
    expect(result).toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
  });
});
