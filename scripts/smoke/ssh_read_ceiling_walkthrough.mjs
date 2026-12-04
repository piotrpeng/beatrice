#!/usr/bin/env node
/**
 * 真机走查：SSH 读取上限与多字节解码（走真 helper daemon，不经 Server）。
 *
 * 直接起 bundle 的 `--serve` 守护进程，用 NDJSON 说它的原生协议，绕开 Server
 * 与桌面——这样同一个 bundle 可以拿新旧两份各跑一遍，得到可对比的证据。
 *
 * 要验的是 shell 那条路径（RPC 那条没动），所以靶机必须装不上远端文件服务：
 * 走查期间把靶机 home 设成不可写，让探测失败、降级到 shell。
 *
 * 用法（在能连靶机、有 node 的机器上）：
 *   node ssh_read_ceiling_walkthrough.mjs --bundle <path> --label old
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) {
  args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
}
const BUNDLE = args.bundle;
const LABEL = args.label ?? 'run';
const TARGET_HOST = args.target ?? 'kwork-sshd-lab';
const TARGET_USER = 'sshtest';
const TARGET_PASS = 'sshtest123';
const ROOT = '/home/sshtest/readwalk';
const HOST_ID = 'verify-target';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), `verify-${LABEL}-`));
const SOCK = path.join(HOME, 'helper.sock');

/** hoststore layout: hosts.json + keys/id-<sha1(id)[0:16]> (see hoststore.ts). */
function seedHome() {
  const sshDir = path.join(HOME, '.ssh');
  fs.mkdirSync(path.join(sshDir, 'keys'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(sshDir, 'hosts.json'),
    JSON.stringify([{ id: HOST_ID, host: TARGET_HOST, port: 22, user: TARGET_USER, auth: 'password' }]),
  );
  const secret = crypto.createHash('sha1').update(HOST_ID, 'utf8').digest('hex').slice(0, 16);
  fs.writeFileSync(path.join(sshDir, 'keys', `id-${secret}`), TARGET_PASS, { mode: 0o600 });
}

function startDaemon() {
  const proc = spawn('node', [BUNDLE, '--serve', '--socket', SOCK, '--home', HOME], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', (d) => process.stderr.write(`[daemon] ${d}`));
  return proc;
}

async function waitForSocket(proc, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(SOCK)) return;
    if (proc.exitCode !== null) throw new Error(`daemon exited early: ${proc.exitCode}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('daemon socket never appeared');
}

/** One NDJSON request/response over the helper socket. */
function connect() {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(SOCK);
    sock.once('connect', () => resolve(sock));
    sock.once('error', reject);
  });
}

function rpc(sock, id, op, rpcArgs, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (d) => {
      buf += d.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.push) continue; // unsolicited push (watch/search events)
        if (String(msg.id) !== String(id)) continue;
        sock.off('data', onData);
        clearTimeout(timer);
        resolve(msg);
        return;
      }
    };
    const timer = setTimeout(() => {
      sock.off('data', onData);
      reject(new Error(`rpc ${op} timed out`));
    }, timeoutMs);
    sock.on('data', onData);
    sock.write(`${JSON.stringify({ id, op, timeout_ms: timeoutMs, args: rpcArgs })}\n`);
  });
}

const REPLACEMENT = '\uFFFD';
const results = [];
function record(item, ok, evidence) {
  results.push({ item, ok, evidence });
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${item} :: ${evidence}`);
}

async function main() {
  seedHome();
  const proc = startDaemon();
  await waitForSocket(proc);
  const sock = await connect();
  // The daemon resolves a SAVED host by id from hosts.json (requireSavedHost),
  // so every op carries the id string, not a connection spec.
  const hostArg = HOST_ID;

  // 1. 500KB read — the old shell cap was 350KB, the tool promises 2MB.
  const big = await rpc(sock, 1, 'fs_read', { host: hostArg, path: `${ROOT}/big500k.txt` });
  if (!big.ok) {
    record('500KB 读', false, `error ${big.code}: ${big.message}`);
  } else {
    const len = Buffer.byteLength(big.data.content ?? '', 'utf8');
    record(
      '500KB 读（旧上限 350KB / 工具承诺 2MB）',
      big.data.truncated === false && len === 512000,
      `transport=${big.data.transport ?? '?'} size=${big.data.size} contentBytes=${len} truncated=${big.data.truncated}`,
    );
  }

  // 2. A capped read that lands mid-character must not return mojibake.
  const capped = await rpc(sock, 2, 'fs_read', {
    host: hostArg,
    path: `${ROOT}/cjk.txt`,
    max_bytes: 7,
  });
  if (!capped.ok) {
    record('截断落在字符中间', false, `error ${capped.code}: ${capped.message}`);
  } else {
    const content = capped.data.content ?? '';
    record(
      '截断落在字符中间不带 U+FFFD',
      !content.includes(REPLACEMENT),
      `truncated=${capped.data.truncated} content=${JSON.stringify(content)}`,
    );
  }

  // 3. Whole-file CJK read must be byte-exact.
  const cjk = await rpc(sock, 3, 'fs_read', { host: hostArg, path: `${ROOT}/cjk.txt` });
  if (!cjk.ok) {
    record('整文件多字节读', false, `error ${cjk.code}: ${cjk.message}`);
  } else {
    const expected = 'hello 中文 world\nsecond 世界 line\nthird plain\n';
    record(
      '整文件多字节读逐字节一致',
      cjk.data.content === expected,
      `got=${JSON.stringify(cjk.data.content)}`,
    );
  }

  // 4. grep output is raw text on the shared shell — the path the old per-chunk
  //    decode mangled. Every line of cjkbig.txt is dense CJK (2000 matches,
  //    ~80KB of stdout), so many chunk boundaries land inside a character.
  const grep = await rpc(sock, 4, 'fs_grep', {
    host: hostArg,
    path: ROOT,
    pattern: '测试数据',
    max_matches: 2000,
  });
  if (!grep.ok) {
    record('多字节 grep', false, `error ${grep.code}: ${grep.message}`);
  } else {
    const matches = grep.data.matches ?? [];
    const bad = matches.filter((m) => String(m).includes(REPLACEMENT));
    record(
      '多字节 grep 输出无 U+FFFD',
      bad.length === 0 && matches.length > 0,
      `transport=${grep.data.transport ?? '?'} tool=${grep.data.tool} matches=${matches.length} 乱码=${bad.length} 首条=${JSON.stringify(matches[0] ?? null).slice(0, 90)}`,
    );
  }

  // 5. tree's file names ride the same shell stdout.
  const tree = await rpc(sock, 5, 'fs_tree', { host: hostArg, path: ROOT, cap: 2000 });
  if (!tree.ok) {
    record('多字节文件名 tree', false, `error ${tree.code}: ${tree.message}`);
  } else {
    const names = (tree.data.items ?? []).map((e) => e.name ?? '');
    const cjkNames = names.filter((n) => /[\u4e00-\u9fff]/.test(n));
    const badNames = names.filter((n) => String(n).includes(REPLACEMENT));
    record(
      '多字节文件名 tree 无 U+FFFD',
      badNames.length === 0 && cjkNames.length >= 2,
      `中文名=${JSON.stringify(cjkNames)} 乱码=${badNames.length}`,
    );
  }

  sock.end();
  proc.kill('SIGKILL');
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n# ${LABEL}: ${results.length - failed}/${results.length} 通过`);
  fs.writeFileSync(
    path.join(os.tmpdir(), `verify-${LABEL}.json`),
    JSON.stringify({ label: LABEL, bundle: BUNDLE, results }, null, 2),
  );
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(`fatal: ${err?.stack ?? err}`);
  process.exit(2);
});
