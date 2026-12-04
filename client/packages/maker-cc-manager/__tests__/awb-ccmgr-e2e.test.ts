/**
 * E2E (gated): real AWB cc-mgr turn over the WebSocket bridge — the original
 * remote Claude path, end to end.
 *
 * Connects to an EXISTING AWB Server that hosts the cc-mgr daemon (Linux/Docker
 * with `--no-strip-env` inheriting the server gateway env). It starts a real
 * cc-mgr SDK session and sends one user message, proving:
 *
 *   desktop RpcClient → AWB /cc-mgr bridge → cc-mgr daemon → SDK → claude → gateway
 *
 * Gated by AWB_CCMGR_E2E=1 plus:
 *   AWB_E2E_SERVER_URL  (default http://127.0.0.1:8788)
 *   AWB_E2E_TOKEN       (operator access token; required)
 *   AWB_E2E_CWD         (server-side workspace path; required)
 *   AWB_SMOKE_CLAUDE_BIN (default /usr/local/bin/claude)
 *   AWB_SMOKE_MODEL      (default deepseek-v4-flash)
 *
 * Run from the maker-cc-manager package (vitest handles TS + .js→.ts imports):
 *   AWB_CCMGR_E2E=1 AWB_E2E_TOKEN=... AWB_E2E_CWD=/data/... pnpm exec vitest run __tests__/awb-ccmgr-e2e.test.ts
 */

import { Duplex } from 'node:stream';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';

import { RpcClient, createRemoteQuery, SERVER_METHODS } from '../src/index.js';

const E2E = process.env.AWB_CCMGR_E2E === '1';
const serverUrl = process.env.AWB_E2E_SERVER_URL || 'http://127.0.0.1:8788';
const token = process.env.AWB_E2E_TOKEN || '';
const cwd = process.env.AWB_E2E_CWD || '';
const claudeBin = process.env.AWB_SMOKE_CLAUDE_BIN || '/usr/local/bin/claude';
const model = process.env.AWB_SMOKE_MODEL || 'deepseek-v4-flash';

function wsToDuplex(ws: WebSocket): Duplex {
  const duplex = new Duplex({
    read() {
      /* push-driven */
    },
    write(chunk: Buffer, _enc, cb) {
      if (ws.readyState === WebSocket.OPEN) ws.send(chunk, cb);
      else cb(new Error('websocket not open'));
    },
    final(cb) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      cb();
    },
    destroy(err, cb) {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
      cb(err);
    },
  });
  ws.on('message', (data) => {
    duplex.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
  });
  ws.on('close', () => duplex.destroy());
  ws.on('error', (err) => duplex.destroy(err));
  return duplex;
}

describe('AWB cc-mgr real turn (original path, E2E)', () => {
  it.runIf(E2E && token && cwd)('SDK query over the bridge produces assistant text', async () => {
    const wsUrl = serverUrl.replace(/^http/, 'ws').replace(/\/+$/, '') + '/cc-mgr';
    const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${token}` } });
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve());
      ws.on('error', reject);
    });
    const duplex = wsToDuplex(ws);
    const client = new RpcClient(duplex, {});
    try {
      const hello = await client.hello({ timeoutMs: 10_000 });
      expect(hello.protocolVersion).toBe(3);

      client.setRequestHandler(SERVER_METHODS.APPROVAL_REQUEST, async (params) => {
        const p = params as { kind: string };
        return { kind: p.kind, behavior: 'deny', reason: 'smoke auto-deny' };
      });

      const sessionId = `smoke-turn-${Date.now()}`;
      const remote = await createRemoteQuery({
        client,
        sessionId,
        startParams: {
          cwd,
          model,
          env: {},
          permissionMode: 'bypassPermissions',
          extraOptions: { pathToClaudeCodeExecutable: claudeBin },
        },
        rpcTimeoutMs: 15_000,
      });
      // SDK prompt shape: { type: 'user', message: { role: 'user', content } }.
      await remote.send({ type: 'user', message: { role: 'user', content: 'Reply with exactly: SMOKE_OK' } });

      let sawText = false;
      let eventCount = 0;
      const seenTypes = new Set<string>();
      for await (const msg of remote) {
        eventCount++;
        const m = (msg as { message?: unknown })?.message;
        const raw = (m ?? msg) as {
          type?: string;
          event?: { type?: string };
          content?: Array<{ type?: string; text?: string }>;
          message?: { content?: Array<{ type?: string; text?: string }> };
        };
        if (raw.type) seenTypes.add(raw.type);
        // SDK "message" events carry content blocks at the top level of the
        // message object; a text block means output.
        if (
          raw.type === 'message' &&
          (raw.content as Array<{ type?: string }> | undefined)?.some((c) => c.type === 'text')
        ) {
          sawText = true;
        }
        if (raw.type === 'stream_event' && raw.event?.type === 'text') sawText = true;
        // Terminal — stop draining to avoid waiting forever after the turn.
        if (raw.type === 'result' || raw.type === 'done' || raw.type === 'session/closed') break;
      }
      console.log('E2E_DEBUG', JSON.stringify({ eventCount, seenTypes: [...seenTypes], sawText }));
      expect(sawText).toBe(true);
    } finally {
      client.dispose();
      ws.close();
    }
  }, 90_000);
});
