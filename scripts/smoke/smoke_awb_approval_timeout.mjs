#!/usr/bin/env node
/**
 * Smoke: AWB 桥上审批卡的真实超时值（E2E，直连现有 lab Server）。
 *
 * 验的是「远端链路的审批请求挂起多久才被收口」，也就是 110s → 29min / 120s → 30min
 * 这一次改动的实际效果。做法：
 *
 *   1. 经 /cc-mgr 桥起一个真实 SDK 会话（permissionMode=default，工具调用必须审批）；
 *   2. 收到 daemon 的反向审批请求后**故意不回应**，记录挂起时长；
 *   3. 断言它撑过旧超时（120s）——这正是改动前的失败点。
 *
 * 不用等到 29/30 分钟：只证明「超过 120s 仍未被收口」即可区分新旧行为。
 * 超时上限用 --wait 控制，默认 150s（> 旧 120s，远小于新 29min）。
 *
 * Usage:
 *   node scripts/smoke/smoke_awb_approval_timeout.mjs <server-url> <token> <cwd> [--wait 150]
 *
 * 硬连接式：任何一步不成立都非零退出。
 */

import { createExecutionSession } from './awb_execution_session.mjs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const require = createRequire(path.join(repoRoot, 'client', 'apps', 'desktop', 'package.json'));
const { WebSocket } = require('ws');

const argv = process.argv.slice(2);
const waitIdx = argv.indexOf('--wait');
const waitSec = waitIdx >= 0 ? Number(argv[waitIdx + 1]) : 150;
const positional = argv.filter((a, i) => !a.startsWith('--') && i !== waitIdx + 1);
const [serverUrl, token, cwd] = positional;

if (!serverUrl || !token || !cwd) {
  console.error(
    'usage: smoke_awb_approval_timeout.mjs <server-url> <token> <cwd> [--wait 150]',
  );
  process.exit(2);
}
if (!Number.isFinite(waitSec) || waitSec <= 0) {
  console.error('SMOKE_FAIL --wait must be a positive number of seconds');
  process.exit(2);
}

const awbSessionId = await createExecutionSession(serverUrl, token, cwd, 'claude');

/** 旧行为的上限：审批在 120s（daemon RPC 超时）就会被 deny 掉。 */
const OLD_TIMEOUT_MS = 120_000;
const waitMs = waitSec * 1000;

/** 从源码读 PROTOCOL_VERSION，不写死（历史教训见 smoke_awb_ccmgr_bridge.mjs）。 */
import fs from 'node:fs';
function readProtocolVersion() {
  const src = fs.readFileSync(
    path.join(repoRoot, 'client', 'packages', 'maker-cc-manager', 'src', 'protocol.ts'),
    'utf8',
  );
  const m = /export const PROTOCOL_VERSION = (\d+)/.exec(src);
  if (!m) {
    console.error('SMOKE_FAIL cannot read PROTOCOL_VERSION');
    process.exit(2);
  }
  return Number(m[1]);
}

const wsUrl = `${serverUrl.replace(/^http/, 'ws').replace(/\/+$/, '')}/cc-mgr`;
const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${token}` } });

let nextId = 1;
const pending = new Map();
/**
 * daemon → 我们 的反向审批请求：故意不回应。
 *
 * `deniedAt` 是**判别新旧行为的关键信号**。daemon 的超时本身不给客户端发任何帧，
 * 所以"没收到通知"不能当作"没超时"；但超时后 daemon 会把 deny 交回 SDK，SDK 立刻
 * 产出一条失败的 tool_result（实测 content='approval request failed',
 * is_error=true）并经桥转发到我们这一侧。旧的 120s 超时必然在窗口内留下这条
 * 记录；新的 30 分钟行为下审批一直挂着，不会有任何 tool_result。
 */
const approvalSeen = { at: null, kind: null, requestId: null, deniedAt: null };

/** 该帧是否是"审批被拒"留下的失败 tool_result —— 超时收口的直接证据。 */
function isDeniedToolResult(msg) {
  if (msg?.type !== 'notification' || msg.method !== 'query/event') return false;
  const message = msg.params?.message;
  if (!message || message.type !== 'user') return false;
  const content = message.message?.content;
  if (!Array.isArray(content)) return false;
  return content.some(
    (block) =>
      block?.type === 'tool_result' &&
      block.is_error === true &&
      typeof block.content === 'string' &&
      /approval request failed|timed out/i.test(block.content),
  );
}

/**
 * AWB 侧的 /cc-mgr 桥按 NDJSON **逐行**切帧转发（`awb_node/session/ccmgr.py` 的
 * forward() 用 find(b"\n") 断行）。不带结尾换行的帧会一直留在桥的缓冲里，永远
 * 到不了 daemon —— 表现就是握手没有任何响应。必须补 `\n`。
 */
function send(obj) {
  ws.send(JSON.stringify(obj) + '\n');
}

function request(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, method });
    send({ type: 'request', id, method, params });
  });
}

const hardStop = setTimeout(() => {
  console.error(`SMOKE_FAIL hard stop after ${waitSec + 30}s (no verdict reached)`);
  ws.terminate();
  process.exit(1);
}, waitMs + 30_000);
hardStop.unref?.();

ws.on('error', (err) => {
  console.error(`SMOKE_FAIL websocket error: ${err.message}`);
  process.exit(1);
});

/**
 * 下行也是 NDJSON：桥会把多行并进同一个 WS 帧（daemon 连续 write + 桥按字节
 * 转发时）。必须按 \n 切开逐行解析 —— 整帧 JSON.parse 会在含多行时直接抛错，
 * 表现成"审批请求从没到过"（其实到了，只是被解析异常吞掉）。
 */
let downBuf = '';
ws.on('message', (raw) => {
  downBuf += raw.toString();
  for (;;) {
    const nl = downBuf.indexOf('\n');
    if (nl < 0) break;
    const line = downBuf.slice(0, nl).trim();
    downBuf = downBuf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    handleFrame(msg);
  }
});

function handleFrame(msg) {
  if (msg.type === 'response') {
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.error) entry.reject(new Error(`[${msg.error.code}] ${msg.error.message}`));
    else entry.resolve(msg.result);
    return;
  }
  if (msg.type === 'request') {
    // 反向请求 —— 审批就走这里。故意不回，测它挂多久。
    if (msg.method === 'approval/request') {
      const kind = msg.params?.kind ?? 'unknown';
      if (approvalSeen.at === null) {
        approvalSeen.at = Date.now();
        approvalSeen.kind = kind;
        approvalSeen.requestId = msg.params?.requestId;
        console.log(
          `APPROVAL_SEEN kind=${kind} requestId=${String(approvalSeen.requestId)} ` +
            `t=${new Date().toISOString()} (故意不回应，观察挂起时长)`,
        );
      }
      return;
    }
    // 其它反向请求一律拒绝，避免 turn 卡在无关环节。
    send({
      type: 'response',
      id: msg.id,
      error: { code: -32601, message: `smoke declines ${msg.method}` },
    });
    return;
  }
  // 审批挂起期间若出现"被拒"的 tool_result，说明有人替它做了结论（旧超时的 deny）。
  if (approvalSeen.at !== null && approvalSeen.deniedAt === null && isDeniedToolResult(msg)) {
    approvalSeen.deniedAt = Date.now();
  }
}

function msSinceApproval() {
  return approvalSeen.at === null ? null : Date.now() - approvalSeen.at;
}

async function main() {
  await new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
  });

  const hello = await request('protocol/hello', {
    protocolVersion: readProtocolVersion(),
    clientVersion: 'smoke-approval-timeout',
  });
  if (hello?.protocolVersion !== readProtocolVersion()) {
    console.error(`SMOKE_FAIL protocol version mismatch: ${JSON.stringify(hello)}`);
    process.exit(1);
  }
  console.log('HELLO_OK');

  const sessionId = `smoke-approval-${Date.now()}`;
  const start = await request('query/start', {
    awbSessionId,
    sessionId,
    cwd,
    model: process.env.AWB_SMOKE_MODEL || 'deepseek-v4-flash',
    env: {},
    // default → 工具调用必须经 canUseTool → 反向审批。
    permissionMode: 'default',
    hostPermissionMode: 'ask',
    // SDK 在容器里找不到自带的 native CLI，必须显式指到节点上的 claude
    // （桌面真实链路同样经 extraOptions 传这个字段，见 cc-manager-client.ts）。
    extraOptions: {
      pathToClaudeCodeExecutable: process.env.AWB_SMOKE_CLAUDE_BIN || '/usr/local/bin/claude',
    },
  });
  if (!start) {
    console.error('SMOKE_FAIL query/start returned no result');
    process.exit(1);
  }
  console.log(`QUERY_STARTED sessionId=${sessionId}`);

  // 触发一次需要审批的工具调用。
  //
  // 用 Write 而不是 Bash:cc CLI 对 `echo` 这类安全只读命令会自动放行,
  // canUseTool 根本不会被调用,审批帧也就不会出现(实测踩过)。写文件在
  // default 档下必然要问。
  await request('query/send', {
    sessionId,
    message: {
      type: 'user',
      message: {
        role: 'user',
        content:
          'Use the Write tool to create a file named smoke-approval-probe.txt ' +
          'in the current directory with the content: hello',
      },
    },
  });
  console.log('TURN_SENT');

  // 轮询等待审批请求出现。
  const seenDeadline = Date.now() + 90_000;
  while (approvalSeen.at === null && Date.now() < seenDeadline) {
    await new Promise((r) => setTimeout(r, 500));
  }
  if (approvalSeen.at === null) {
    console.error(
      'SMOKE_FAIL no approval/request arrived within 90s; cannot measure timeout ' +
        '(检查 permissionMode / 该模型是否真的会调用工具)',
    );
    process.exit(1);
  }

  // 关键断言：挂起到现在还没被收口，且必须已越过旧超时。
  const stillPendingMs = waitMs;
  console.log(
    `WAITING ${waitSec}s without answering (旧超时 ${OLD_TIMEOUT_MS / 1000}s) ...`,
  );
  await new Promise((r) => setTimeout(r, stillPendingMs));

  const elapsed = msSinceApproval();
  // 判别信号：审批挂起期间是否收到"被拒"的 tool_result。旧行为（120s RPC 超时）
  // 会把它留给 SDK 并回落到这一侧；新行为下审批一直挂着，窗口内不会有。
  if (approvalSeen.deniedAt !== null) {
    const at = approvalSeen.deniedAt - approvalSeen.at;
    console.error(
      `SMOKE_FAIL approval was denied ${Math.round(at / 1000)}s after the request ` +
        '(旧行为仍在生效:审批被提前超时收口)',
    );
    process.exit(1);
  }
  if (elapsed < OLD_TIMEOUT_MS) {
    console.error(
      `SMOKE_FAIL measured window ${elapsed}ms < 旧超时 ${OLD_TIMEOUT_MS}ms — 断言无效`,
    );
    process.exit(1);
  }

  console.log(
    `SMOKE_APPROVAL_TIMEOUT_OK kind=${approvalSeen.kind} ` +
      `stillPendingAfter=${Math.round(elapsed / 1000)}s, 未被 deny (旧 120s 已越过)`,
  );
}

main()
  .catch((err) => {
    console.error(`SMOKE_FAIL ${err?.stack || err}`);
    process.exit(1);
  })
  .finally(() => {
    clearTimeout(hardStop);
    try {
      ws.close();
    } catch {
      /* ignore */
    }
    setTimeout(() => process.exit(0), 200).unref?.();
  });
