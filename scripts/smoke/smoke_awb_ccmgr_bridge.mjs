#!/usr/bin/env node
/**
 * Smoke: AWB Server WebSocket bridge → cc-mgr daemon (original remote Claude path).
 *
 * Desktop-side RpcClient protocol handshake over the AWB `/cc-mgr` bridge
 * instead of SSH `nc -U`. Sends a raw NDJSON protocol/hello frame (no
 * maker-cc-manager source import needed — keeps this runnable with plain node
 * + ws) and verifies the response.
 *
 * Usage:
 *   node scripts/smoke/smoke_awb_ccmgr_bridge.mjs <server-url> <access-token>
 *
 * Requires AWB Server running with cc-mgr hosting enabled (Linux/Docker).
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const require = createRequire(path.join(repoRoot, 'client', 'apps', 'desktop', 'package.json'));
const { WebSocket } = require('ws');

/**
 * 协议版本从 protocol.ts 现读,不抄一份写死。
 *
 * 写死的下场实测过:PROTOCOL_VERSION 从 3 一路 bump 到 5,这个 smoke 一直报
 * INVALID_PROTOCOL_VERSION —— 而它当时被总闸前面那步挡着从没跑到过,所以没人发现。
 * 纯 node 跑不了 TS,所以按源码读常量;读不出来直接失败,不猜默认值。
 */
function readProtocolVersion() {
  const src = fs.readFileSync(
    path.join(repoRoot, 'client', 'packages', 'maker-cc-manager', 'src', 'protocol.ts'),
    'utf8',
  );
  const m = /export const PROTOCOL_VERSION = (\d+)/.exec(src);
  if (!m) {
    console.error('SMOKE_FAIL: cannot read PROTOCOL_VERSION from maker-cc-manager/src/protocol.ts');
    process.exit(2);
  }
  return Number(m[1]);
}

const PROTOCOL_VERSION = readProtocolVersion();

const [serverUrl, token] = process.argv.slice(2);
if (!serverUrl || !token) {
  console.error('usage: smoke_awb_ccmgr_bridge.mjs <server-url> <access-token>');
  process.exit(2);
}

const wsUrl = serverUrl.replace(/^http/, 'ws');
const ws = new WebSocket(`${wsUrl}/cc-mgr`, {
  headers: { Authorization: `Bearer ${token}` },
});
let succeeded = false;

const timeout = setTimeout(() => {
  console.error('SMOKE_TIMEOUT: no hello response in 20s');
  ws.terminate();
  process.exit(1);
}, 20_000);

/** Raw NDJSON hello frame — protocol/hello，版本取自 protocol.ts。 */
function helloFrame(id = 1) {
  return `${JSON.stringify({
    type: 'request',
    id,
    method: 'protocol/hello',
    params: { protocolVersion: PROTOCOL_VERSION, clientId: 'awb-smoke' },
  })}\n`;
}

ws.on('open', () => {
  ws.send(helloFrame());
});

let buffer = '';
ws.on('message', (data) => {
  buffer += Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (!line.trim()) continue;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      continue;
    }
    if (frame.type === 'response' && frame.id === 1) {
      if (frame.error) {
        console.error('SMOKE_FAIL hello error:', JSON.stringify(frame.error));
        clearTimeout(timeout);
        process.exit(1);
      }
      console.log('HELLO_OK', JSON.stringify(frame.result));
      // Second frame: session/list to prove the bridge keeps routing.
      ws.send(
        `${JSON.stringify({
          type: 'request',
          id: 2,
          method: 'session/list',
          params: {},
        })}\n`,
      );
      return;
    }
    if (frame.type === 'response' && frame.id === 2) {
      if (frame.error) {
        console.error('SMOKE_FAIL session/list error:', JSON.stringify(frame.error));
        clearTimeout(timeout);
        process.exit(1);
      }
      console.log('SESSION_LIST_OK', JSON.stringify(frame.result));
      succeeded = true;
      console.log('SMOKE_OK');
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
    console.error('SMOKE_FAIL: socket closed before protocol/hello and session/list completed');
    process.exit(1);
  }
});
