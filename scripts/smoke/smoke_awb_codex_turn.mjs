#!/usr/bin/env node
/**
 * Smoke: 一整轮 codex turn，经 AWB Server 桥真出字、真写文件。
 *
 * 与 smoke_awb_codex_bridge.mjs 的分工：那条只验桥能握手（initialize +
 * model/list）；这条把桌面发一条消息会走的整条链路跑完 ——
 *
 *   本脚本(桌面位置) → /codex-app-server WS 桥 → 该 operator 的 codex daemon
 *   → 平台锁死的 config.toml 里的 provider → 该 operator 的 loopback proxy
 *   → 网关的 Responses API → 出字
 *
 * 顺带验「改动落在 Server 工作区」：让 codex 在 cwd 里建一个带哨兵内容的文件，
 * 脚本只断言 codex 报告成功，文件本体由调用方在 Server 上核对（脚本跑在桌面
 * 位置，看不到 Server 的文件系统 —— 这正是要验的那条边界）。
 *
 * Usage:
 *   node scripts/smoke/smoke_awb_codex_turn.mjs <server-url> <access-token> <cwd> [model]
 *
 * `<cwd>` 是 Server 上的绝对路径（operator 工作区内），例如
 *   /data/operators/<name>/workspaces/default
 *
 * 硬连接式：没有「环境不满足就跳过」的分支；任何一步不成立都非零退出。
 */

import { createExecutionSession } from './awb_execution_session.mjs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const require = createRequire(path.join(repoRoot, 'client', 'apps', 'desktop', 'package.json'));
const { WebSocket } = require('ws');

const [serverUrl, token, cwd, modelArg] = process.argv.slice(2);
if (!serverUrl || !token || !cwd) {
  console.error('usage: smoke_awb_codex_turn.mjs <server-url> <access-token> <cwd> [model]');
  process.exit(2);
}

const awbSessionId = await createExecutionSession(serverUrl, token, cwd, 'codex');

const SENTINEL = `KWORK-CODEX-TURN-${Date.now()}`;
const PROBE_FILE = 'kwork-codex-smoke.txt';

let succeeded = false;
let threadId = null;
let agentText = '';

const ws = new WebSocket(`${serverUrl.replace(/^http/, 'ws')}/codex-app-server`, {
  headers: { Authorization: `Bearer ${token}` },
});

const timeout = setTimeout(() => {
  fail(`turn did not complete in 180s (collected text so far: ${JSON.stringify(agentText.slice(0, 200))})`);
}, 180_000);

function fail(msg) {
  console.error(`SMOKE_FAIL ${msg}`);
  clearTimeout(timeout);
  try {
    ws.terminate();
  } catch {
    /* already gone */
  }
  process.exit(1);
}

function send(id, method, params) {
  ws.send(JSON.stringify({ id, method, params }));
}

ws.on('open', () => {
  send(1, 'initialize', {
    clientInfo: { name: 'awb-turn-smoke', version: '0.0.0' },
    capabilities: { experimentalApi: true },
  });
});

ws.on('message', (data) => {
  const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      continue;
    }
    handle(frame);
  }
});

function handle(frame) {
  // ── 通知（无 id）：累计 agent 文本、等 turn 结束 ──────────────────────────
  if (frame.id === undefined) {
    const m = frame.method;
    if (m === 'item/agentMessage/delta') {
      agentText += frame.params?.delta ?? '';
      return;
    }
    if (m === 'item/completed') {
      const item = frame.params?.item ?? {};
      const t = item.text ?? item.content ?? '';
      if (typeof t === 'string') agentText += t;
      return;
    }
    if (m === 'error') {
      fail(`app-server error notification: ${JSON.stringify(frame.params).slice(0, 400)}`);
    }
    if (m === 'turn/completed') {
      const turn = frame.params?.turn ?? {};
      if (turn.status !== 'completed') {
        fail(`turn ended with status=${turn.status} error=${JSON.stringify(turn.error)}`);
      }
      if (!agentText.includes(SENTINEL)) {
        fail(`turn completed but the sentinel never came back. text=${JSON.stringify(agentText.slice(0, 400))}`);
      }
      console.log('TURN_OK', JSON.stringify({ chars: agentText.length }));
      console.log(`WROTE_FILE_EXPECTED ${path.posix.join(cwd, PROBE_FILE)}`);
      console.log('SMOKE_OK');
      succeeded = true;
      clearTimeout(timeout);
      ws.close();
      process.exit(0);
    }
    return;
  }

  // ── 响应（带 id）─────────────────────────────────────────────────────────
  if (frame.error) fail(`rpc id=${frame.id} error: ${JSON.stringify(frame.error)}`);

  if (frame.id === 1) {
    const home = frame.result?.codexHome;
    if (typeof home !== 'string' || !home.startsWith('/data/operators/')) {
      fail(`initialize returned a codexHome outside any personal_root: ${home}`);
    }
    console.log('INITIALIZE_OK', JSON.stringify({ codexHome: home }));
    send(2, 'thread/start', {
      awbSessionId,
      cwd,
      ...(modelArg ? { model: modelArg } : {}),
      approvalPolicy: 'never',
      sandbox: 'workspace-write',
    });
    return;
  }

  if (frame.id === 2) {
    threadId = frame.result?.threadId ?? frame.result?.thread?.id;
    if (!threadId) fail(`thread/start returned no threadId: ${JSON.stringify(frame.result)}`);
    console.log('THREAD_OK', JSON.stringify({ threadId }));
    send(3, 'turn/start', {
      threadId,
      input: [
        {
          type: 'text',
          text:
            `Create a file named ${PROBE_FILE} in the current directory whose only ` +
            `content is the line ${SENTINEL}. Then reply with exactly ${SENTINEL} and nothing else.`,
        },
      ],
      summary: 'auto',
    });
    return;
  }

  if (frame.id === 3) {
    console.log('TURN_STARTED');
  }
}

ws.on('error', (err) => {
  fail(`WS_ERROR: ${err?.message ?? String(err)}`);
});

ws.on('close', () => {
  clearTimeout(timeout);
  if (!succeeded) {
    console.error('SMOKE_FAIL: socket closed before the turn completed');
    process.exit(1);
  }
});
