#!/usr/bin/env node
/**
 * Smoke：审批卡与 resume 这两条链路经 AWB 桥是否真的通（方案 §10.2 第 6、7 步）。
 *
 * 与 smoke_awb_codex_turn.mjs 的分工：那条验「能出字、能改 Server 工作区的文件」；
 * 这条验两件光看出字看不出来的事 ——
 *
 *   6) 审批：thread 起在 approvalPolicy=untrusted，codex 执行命令前必须反向发起
 *      `item/commandExecution/requestApproval` **ServerRequest**（带 id，要我们回
 *      response）。桥要能把这个反向请求原样送到桌面这一侧，我们回 accept 之后
 *      turn 才能继续。桥只要漏掉反向方向，turn 会挂死在这里 —— 所以这条同时是
 *      「桥是双向的」的证据。
 *
 *   7) resume：turn 结束后断开连接，重连、`thread/resume` 同一个 threadId，问它
 *      上一轮的哨兵。答得出来 = rollout 落在 operator 的 $CODEX_HOME 里且被读回。
 *
 * Usage:
 *   node scripts/smoke/smoke_awb_codex_approval_resume.mjs <server-url> <token> <cwd> [model]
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
  console.error('usage: smoke_awb_codex_approval_resume.mjs <server-url> <token> <cwd> [model]');
  process.exit(2);
}

const awbSessionId = await createExecutionSession(serverUrl, token, cwd, 'codex');

const SECRET = `SECRET-${Date.now().toString(36).toUpperCase()}`;
const PROBE_FILE = 'kwork-codex-approval-probe.txt';
const wsUrl = `${serverUrl.replace(/^http/, 'ws')}/codex-app-server`;

function fail(msg) {
  console.error(`SMOKE_FAIL ${msg}`);
  process.exit(1);
}

/**
 * 一次连接的生命周期。`drive` 收到每个 frame，用 send() 发帧，
 * 调 done(value) 结束这次连接。
 */
function session(drive, label) {
  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${token}` } });
    let settled = false;
    const timer = setTimeout(() => fail(`${label}: 180s 内没跑完`), 180_000);

    const send = (frame) => ws.send(JSON.stringify(frame));
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.close();
      resolve(value);
    };

    ws.on('open', () => {
      send({ id: 1, method: 'initialize', params: {
        clientInfo: { name: 'awb-approval-resume-smoke', version: '0.0.0' },
        capabilities: { experimentalApi: true },
      } });
    });

    ws.on('message', (data) => {
      for (const line of String(data).split('\n')) {
        if (!line.trim()) continue;
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          continue;
        }
        if (frame.error) fail(`${label}: rpc id=${frame.id} error ${JSON.stringify(frame.error)}`);
        drive(frame, send, done);
      }
    });

    ws.on('error', (err) => fail(`${label}: WS_ERROR ${err?.message ?? err}`));
    ws.on('close', () => {
      if (!settled) fail(`${label}: 连接在跑完之前就断了`);
    });
  });
}

let thread = null;
let approvalSeen = false;
let resumeText = '';

// ── 第 6 步：审批 ───────────────────────────────────────────────────────────
// sandbox=read-only + approvalPolicy=untrusted：codex 想执行任何命令都得先问。
const phase1 = await session((frame, send, done) => {
  // ServerRequest：带 id 且带 method = codex 反向来问我们。
  if (frame.id !== undefined && frame.method === 'item/commandExecution/requestApproval') {
    console.log('APPROVAL_REQUESTED', JSON.stringify({
      command: frame.params?.command,
      cwd: frame.params?.cwd,
    }));
    approvalSeen = true;
    send({ id: frame.id, result: { decision: 'accept' } });
    return;
  }
  if (frame.id !== undefined && String(frame.method ?? '').endsWith('/requestApproval')) {
    console.log('APPROVAL_REQUESTED_OTHER', frame.method);
    approvalSeen = true;
    send({ id: frame.id, result: { decision: 'accept' } });
    return;
  }

  if (frame.id === 1) {
    send({ id: 2, method: 'thread/start', params: { awbSessionId,
      cwd,
      ...(modelArg ? { model: modelArg } : {}),
      approvalPolicy: 'untrusted',
      sandbox: 'read-only',
    } });
    return;
  }
  if (frame.id === 2) {
    const threadId = frame.result?.threadId ?? frame.result?.thread?.id;
    if (!threadId) fail(`thread/start 没给 threadId: ${JSON.stringify(frame.result)}`);
    console.log('THREAD_OK', threadId);
    // 必须是**沙箱挡得住**的动作。`echo` 这类在 codex 的可信命令表里,untrusted
    // 策略下根本不会问 —— 拿它当探针会得出「审批没通」的假结论(实测踩过)。
    // read-only 沙箱下写文件必须升级权限,codex 只能反过来问我们。
    send({ id: 3, method: 'turn/start', params: {
      threadId,
      input: [{ type: 'text', text:
        `Write the text ${SECRET} into a new file named ${PROBE_FILE} in the current ` +
        `directory. You will need to escalate permissions to do this. Then reply with ` +
        `the single word DONE.` }],
      summary: 'auto',
    } });
    thread = threadId;
    return;
  }
  if (frame.id === undefined && frame.method === 'turn/completed') {
    const status = frame.params?.turn?.status;
    if (status !== 'completed') fail(`第一轮 status=${status} ${JSON.stringify(frame.params?.turn?.error)}`);
    done({ thread });
  }
}, 'phase1');

if (!approvalSeen) {
  fail('turn 跑完了但审批请求一次都没来 —— 桥的反向方向没通，或者策略没生效');
}
console.log('STEP6_OK approval request 收到并 accept，turn 正常结束');

// ── 第 7 步：resume ─────────────────────────────────────────────────────────
// 全新连接（上一条 WS 已关），只靠 threadId 把上下文捞回来。
await session((frame, send, done) => {
  if (frame.id !== undefined && String(frame.method ?? '').endsWith('/requestApproval')) {
    send({ id: frame.id, result: { decision: 'accept' } });
    return;
  }
  if (frame.id === 1) {
    send({ id: 2, method: 'thread/resume', params: { awbSessionId,
      threadId: phase1.thread,
      cwd,
      approvalPolicy: 'never',
      sandbox: 'read-only',
      excludeTurns: true,
    } });
    return;
  }
  if (frame.id === 2) {
    const id = frame.result?.thread?.id ?? frame.result?.threadId;
    if (id !== phase1.thread) fail(`resume 回来的 threadId 不一致: ${id} != ${phase1.thread}`);
    console.log('RESUME_OK', id);
    send({ id: 3, method: 'turn/start', params: {
      threadId: phase1.thread,
      input: [{ type: 'text', text:
        'Earlier in this same conversation you wrote a token starting with SECRET- into a ' +
        'file. Reply with that exact token and nothing else. Do not run any commands.' }],
      summary: 'auto',
    } });
    return;
  }
  if (frame.id === undefined) {
    if (frame.method === 'item/agentMessage/delta') {
      resumeText += frame.params?.delta ?? '';
      return;
    }
    if (frame.method === 'item/completed') {
      const t = frame.params?.item?.text ?? frame.params?.item?.content ?? '';
      if (typeof t === 'string') resumeText += t;
      return;
    }
    if (frame.method === 'turn/completed') {
      const status = frame.params?.turn?.status;
      if (status !== 'completed') fail(`resume 轮 status=${status}`);
      done(null);
    }
  }
}, 'phase2');

if (!resumeText.includes(SECRET)) {
  fail(`resume 之后模型记不起上一轮的哨兵。收到: ${JSON.stringify(resumeText.slice(0, 300))}`);
}
console.log('STEP7_OK resume 后历史还在，模型复述出了上一轮的哨兵');
console.log('SMOKE_OK');
process.exit(0);
