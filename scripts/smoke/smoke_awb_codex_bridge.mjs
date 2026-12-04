#!/usr/bin/env node
/**
 * Smoke: AWB Server WebSocket bridge → codex app-server daemon.
 *
 * 对标 smoke_awb_ccmgr_bridge.mjs，但走 codex 的 app-server JSON-RPC：
 * 直接发裸 NDJSON 帧（不 import maker-core，保持纯 node + ws 可跑）。
 *
 * 注意 codex 的 JSON-RPC **不带 `jsonrpc: "2.0"` 字段**，见
 * packages/maker-core/src/agents/codex/app-server/protocol.ts 的说明。
 *
 * 硬连接式：没有「环境不满足就跳过」的分支。连不上 / 握不了手 / 拿不到
 * per-operator 的 codexHome，一律非零退出。
 *
 * Usage:
 *   node scripts/smoke/smoke_awb_codex_bridge.mjs <server-url> <access-token>
 *
 * 需要执行节点已装 codex standalone 并开启 codex 托管（Linux/Docker）。
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const require = createRequire(path.join(repoRoot, 'client', 'apps', 'desktop', 'package.json'));
const { WebSocket } = require('ws');

const [serverUrl, token] = process.argv.slice(2);
if (!serverUrl || !token) {
  console.error('usage: smoke_awb_codex_bridge.mjs <server-url> <access-token>');
  process.exit(2);
}

/** 只有走到最后一帧才置 true；close/error 一律按失败退出，不 fail-open。 */
let succeeded = false;

const wsUrl = serverUrl.replace(/^http/, 'ws');
const ws = new WebSocket(`${wsUrl}/codex-app-server`, {
  headers: { Authorization: `Bearer ${token}` },
});

const timeout = setTimeout(() => {
  console.error('SMOKE_TIMEOUT: no initialize response in 30s');
  ws.terminate();
  process.exit(1);
}, 30_000);

function send(id, method, params) {
  // 消息式传输：桥两侧都是 WebSocket，一帧一条 JSON，不加 NDJSON 的换行。
  ws.send(JSON.stringify({ id, method, params }));
}

ws.on('open', () => {
  send(1, 'initialize', {
    clientInfo: { name: 'awb-smoke', version: '0.0.0' },
    capabilities: { experimentalApi: true },
  });
});

function fail(msg) {
  console.error(`SMOKE_FAIL ${msg}`);
  clearTimeout(timeout);
  process.exit(1);
}

ws.on('message', (data) => {
  const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
  // 一帧通常就是一条 JSON；按换行切一次，顺带容纳一帧里塞了多条的情况。
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      continue;
    }
    // notification（无 id）不参与判定，直接跳过。
    if (frame.id === undefined) continue;

    if (frame.id === 1) {
      if (frame.error) fail(`initialize error: ${JSON.stringify(frame.error)}`);
      const codexHome = frame.result?.codexHome;
      if (typeof codexHome !== 'string' || !codexHome) {
        fail(`initialize returned no codexHome: ${JSON.stringify(frame.result)}`);
      }
      // 隔离证据：codexHome 必须落在某个 operator 的 personal_root 里，
      // 不能是共享 supervisor 目录，也不能是桌面本机的 codex-home。
      if (!codexHome.startsWith('/data/operators/')) {
        fail(`codexHome not under a personal_root (isolation): ${codexHome}`);
      }
      console.log('INITIALIZE_OK', JSON.stringify({ codexHome, userAgent: frame.result.userAgent }));
      // 第二帧：证明桥在握手之后还继续路由。
      send(2, 'model/list', {});
      continue;
    }

    if (frame.id === 2) {
      if (frame.error) fail(`model/list error: ${JSON.stringify(frame.error)}`);
      const items = frame.result?.models ?? frame.result?.items ?? frame.result;
      const count = Array.isArray(items) ? items.length : 0;
      console.log('MODEL_LIST_OK', `count=${count}`);
      console.log('SMOKE_OK');
      succeeded = true;
      clearTimeout(timeout);
      ws.close();
      process.exit(0);
    }
  }
});

ws.on('error', (err) => {
  console.error('WS_ERROR:', err?.message ?? String(err));
  clearTimeout(timeout);
  process.exit(1);
});

ws.on('close', () => {
  clearTimeout(timeout);
  if (!succeeded) {
    console.error('SMOKE_FAIL: socket closed before the bridge completed the handshake');
    process.exit(1);
  }
});
