/**
 * streamForward.test.ts —— 用户自定义本机 MCP 的字节隧道, bundle → daemon 转发半。
 *
 * 与 forward.test.ts 同一种测试方式:起一个真的 unix socket 假 daemon,验证
 * push/pull 请求原样送达、daemon 不在时不挂起。
 */

import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

import { afterEach, describe, expect, it } from 'vitest';

import { PROTOCOL_VERSION } from '@cindy/maker-cc-manager';

import { forwardMcpStream } from '../src/streamForward.js';

const servers: net.Server[] = [];
const sockPaths: string[] = [];

function tmpSock(name: string): string {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bb-stream-')), `${name}.sock`);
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

describe.skipIf(!hasUnixSockets)('forwardMcpStream unix socket', () => {
  it('push 把 sessionId / server / op / line 原样交给 daemon', async () => {
    const sock = tmpSock('push-ok');
    const seen: Record<string, unknown>[] = [];
    await startFakeDaemon(sock, (params) => {
      seen.push(params);
      return { ok: true, op: 'push' };
    });

    const result = await forwardMcpStream(
      { sockPath: sock, sessionId: 's-1', server: 'blender' },
      'push',
      '{"jsonrpc":"2.0","method":"initialize"}',
    );

    expect(result).toEqual({ ok: true, op: 'push' });
    expect(seen).toEqual([
      { sessionId: 's-1', server: 'blender', op: 'push', line: '{"jsonrpc":"2.0","method":"initialize"}' },
    ]);
  });

  it('pull 不带 line 字段(不是空字符串,是压根没有这个 key)', async () => {
    const sock = tmpSock('pull-ok');
    const seen: Record<string, unknown>[] = [];
    await startFakeDaemon(sock, (params) => {
      seen.push(params);
      return { ok: true, op: 'pull', line: 'result-line' };
    });

    const result = await forwardMcpStream({ sockPath: sock, sessionId: 's-1', server: 'blender' }, 'pull');

    expect(result).toEqual({ ok: true, op: 'pull', line: 'result-line' });
    expect(seen[0]).not.toHaveProperty('line');
  });

  it('pull 可注入短超时,daemon 不回就不干等', async () => {
    const sock = tmpSock('hang-pull');
    await startFakeDaemon(sock, () => new Promise(() => undefined));

    const started = Date.now();
    const result = await forwardMcpStream(
      { sockPath: sock, sessionId: 's-hang', server: 'blender' },
      'pull',
      undefined,
      40,
    );
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.errorCode).toBe('HOST_NOT_READY');
  });
});

describe('forwardMcpStream', () => {
  it('daemon 不在时立刻返回 HOST_NOT_READY,不挂起', async () => {
    const result = await forwardMcpStream(
      { sockPath: tmpSock('missing'), sessionId: 's-2', server: 'blender' },
      'pull',
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.errorCode).toBe('HOST_NOT_READY');
  });
});
