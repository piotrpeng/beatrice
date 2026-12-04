/**
 * forward.test.ts —— bundle → daemon 的转发行为。
 *
 * 起一个真的 unix socket 假 daemon:验证「MCP 请求原样送达(带 server 名与
 * sessionId)」, 以及「daemon 不在时不挂起」—— 挂起会让浏览器工具卡到 MCP 的
 * 10 分钟 deadline 才失败, 模型什么都学不到。
 */

import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

import { afterEach, describe, expect, it } from 'vitest';

import { PROTOCOL_VERSION } from '@cindy/maker-cc-manager';

import { forwardMcpRequest } from '../src/forward.js';

const servers: net.Server[] = [];
const sockPaths: string[] = [];

function tmpSock(name: string): string {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bb-')), `${name}.sock`);
  sockPaths.push(p);
  return p;
}

async function startFakeDaemon(
  sockPath: string,
  respond: (params: Record<string, unknown>) => unknown,
): Promise<void> {
  const server = net.createServer((socket) => {
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx = buf.indexOf('\n');
      while (idx >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        idx = buf.indexOf('\n');
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as {
          id: number;
          method: string;
          params: Record<string, unknown>;
        };
        void Promise.resolve(
          msg.method === 'protocol/hello'
            ? { protocolVersion: PROTOCOL_VERSION, managerVersion: 'test' }
            : respond(msg.params),
        ).then((result) => {
          socket.write(`${JSON.stringify({ type: 'response', id: msg.id, result })}\n`);
        });
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
}

afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  for (const p of sockPaths.splice(0)) {
    try {
      fs.rmSync(path.dirname(p), { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

const hasUnixSockets = process.platform !== 'win32';

describe.skipIf(!hasUnixSockets)('forwardMcpRequest unix socket', () => {
  it('把 sessionId / server / op / params 原样交给 daemon,并回传 payload', async () => {
    const sock = tmpSock('ok');
    const seen: Record<string, unknown>[] = [];
    await startFakeDaemon(sock, (params) => {
      seen.push(params);
      return { ok: true, payload: { content: [{ type: 'text', text: 'done' }] } };
    });

    const result = await forwardMcpRequest(
      { sockPath: sock, sessionId: 's-1', server: 'kwork_browser' },
      'callTool',
      { name: 'call_tool', arguments: { name: 'browser_navigate' } },
    );

    expect(result).toEqual({ ok: true, payload: { content: [{ type: 'text', text: 'done' }] } });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({
      sessionId: 's-1',
      server: 'kwork_browser',
      op: 'callTool',
      params: { name: 'call_tool', arguments: { name: 'browser_navigate' } },
    });
  });

  it('listTools 可注入短超时,daemon 不回就不干等', async () => {
    const sock = tmpSock('hang-list');
    await startFakeDaemon(sock, () => new Promise(() => undefined));

    const started = Date.now();
    const result = await forwardMcpRequest(
      { sockPath: sock, sessionId: 's-hang', server: 'kwork_browser' },
      'listTools',
      undefined,
      40,
    );
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.errorCode).toBe('HOST_NOT_READY');
    expect(result.message).toMatch(/timed out after 40ms/i);
  });
});

describe('forwardMcpRequest', () => {
  it('daemon 不在时立刻返回 HOST_NOT_READY,不挂起', async () => {
    const result = await forwardMcpRequest(
      { sockPath: tmpSock('missing'), sessionId: 's-2', server: 'kwork_computer' },
      'listTools',
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.errorCode).toBe('HOST_NOT_READY');
  });
});
