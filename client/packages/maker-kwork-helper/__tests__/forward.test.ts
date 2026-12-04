/**
 * forward.test.ts —— bundle → daemon 的转发行为。
 *
 * 起一个真的 unix socket 假 daemon:既验证「入参原样送达」, 也验证「daemon 不在
 * 时不挂起」—— 后者是 A′ 明确不做版本兼容后唯一的兜底, 挂起会让用户的 /issue
 * 卡到 MCP 10 分钟 deadline 才失败。
 */

import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

import { afterEach, describe, expect, it } from 'vitest';

import { PROTOCOL_VERSION } from '@cindy/maker-cc-manager';

import { forwardSubmitFeedback } from '../src/forward.js';

const servers: net.Server[] = [];
const sockPaths: string[] = [];

function tmpSock(name: string): string {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bh-')), `${name}.sock`);
  sockPaths.push(p);
  return p;
}

/** 假 daemon:回 hello,再把收到的 issue/submit 交给 respond 决定返回什么。 */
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
        const msg = JSON.parse(line) as { id: number; method: string; params: Record<string, unknown> };
        const result =
          msg.method === 'protocol/hello'
            ? { protocolVersion: PROTOCOL_VERSION, managerVersion: 'test' }
            : respond(msg.params);
        socket.write(`${JSON.stringify({ type: 'response', id: msg.id, result })}\n`);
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

describe('forwardSubmitFeedback', () => {
  it('把 sessionId 与草稿原样交给 daemon,并回传结果', async () => {
    const sock = tmpSock('ok');
    let received: Record<string, unknown> | null = null;
    await startFakeDaemon(sock, (params) => {
      received = params;
      return {
        ok: true,
        issueNumber: 42,
        issueUrl: 'https://gitlab.example/issues/42',
        finalTitle: '用户改过的标题',
        editedByUser: true,
      };
    });

    const result = await forwardSubmitFeedback(
      { sockPath: sock, sessionId: 'sess-1' },
      { title: '原始标题', body: '正文', type: 'bug', includeRelatedLogs: true },
    );

    expect(received).toEqual({
      sessionId: 'sess-1',
      title: '原始标题',
      body: '正文',
      type: 'bug',
      includeRelatedLogs: true,
    });
    expect(result).toMatchObject({ ok: true, issueNumber: 42, finalTitle: '用户改过的标题' });
  });

  it('daemon 不在时立刻返回 HOST_NOT_READY,不挂起', async () => {
    const result = await forwardSubmitFeedback(
      { sockPath: tmpSock('missing'), sessionId: 'sess-1' },
      { title: 't', body: 'b', type: 'feature', includeRelatedLogs: false },
    );
    expect(result).toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
  });

  it('daemon 回失败结果时原样透传,不改写错误码', async () => {
    const sock = tmpSock('cancel');
    await startFakeDaemon(sock, () => ({
      ok: false,
      errorCode: 'USER_CANCELLED',
      message: '用户取消了本次提交。',
    }));

    const result = await forwardSubmitFeedback(
      { sockPath: sock, sessionId: 'sess-1' },
      { title: 't', body: 'b', type: 'bug', includeRelatedLogs: false },
    );
    expect(result).toMatchObject({ ok: false, errorCode: 'USER_CANCELLED' });
  });
});
