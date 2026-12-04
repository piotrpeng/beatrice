#!/usr/bin/env node
/**
 * bin/kwork-ssh.ts — stdio MCP entry for the AWB execution node.
 *
 * Usage:
 *   kwork-ssh.cjs                          # stdio MCP server (default)
 *   kwork-ssh.cjs --version                # print bundle version
 *   kwork-ssh.cjs --probe                  # one-shot connectivity test
 *   kwork-ssh.cjs --serve --socket <path>  # per-operator helper daemon
 *
 * --serve runs the connection-pooling daemon the Server talks to (see
 * daemon/server.ts). Optional: --home <dir>, --idle-exit-ms <ms>.
 *
 * --probe reads a JSON object from stdin:
 *   { id, host, port, user, auth, secret, home? }
 * and prints one JSON line to stdout: { ok: true } or { ok: false, errorCode, hint }.
 */

import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { createKworkSshMcpServer, createSshToolRegistry, SSH_BUNDLE_VERSION } from '../mcp.js';
import { startSshDaemon } from '../daemon/server.js';
import { execOnRemote, hostKeyFingerprint, openClient, SshDiagError } from '../ssh2/connect.js';
import type { HostEntry, SshAuth } from '../hoststore.js';
import { errorPayload, mapSshError, okPayload, type ToolResult } from '../tools/_shared.js';
import { SshPool } from '../ssh2/pool.js';
import { projectFiles } from '../ssh2/remotefs.js';

export async function createKworkSshMcpServerStdio(opts?: {
  home?: string;
  sessionId?: string | null;
  proxy?: (name: string, args: Record<string, unknown>) => Promise<ToolResult>;
}): Promise<void> {
  const home = opts?.home ?? os.homedir();
  const homeAbs = path.resolve(home);
  const server = createKworkSshMcpServer({ home: homeAbs, sessionId: opts?.sessionId ?? null, proxy: opts?.proxy });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

function printVersion(): void {
  console.log(JSON.stringify({ name: 'kwork_ssh', version: SSH_BUNDLE_VERSION }));
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function runProbe(): Promise<void> {
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(await readStdin()) as Record<string, unknown>;
  } catch {
    console.log(JSON.stringify({ ok: false, errorCode: 'INTERNAL', hint: 'probe stdin is not JSON' }));
    process.exitCode = 2;
    return;
  }
  const auth = payload.auth === 'password' ? 'password' : 'key';
  const host: HostEntry = {
    id: String(payload.id || 'probe'),
    host: String(payload.host || '').trim(),
    port: Number(payload.port) || 22,
    user: String(payload.user || '').trim(),
    auth: auth as SshAuth,
  };
  const secret = String(payload.secret || '');
  const home = path.resolve(String(payload.home || os.homedir()));
  try {
    await execOnRemote({
      host,
      home,
      secret,
      command: 'true',
      connectTimeoutMs: 12_000,
      label: 'probe',
    });
    console.log(JSON.stringify({ ok: true, id: host.id, host: host.host, port: host.port, user: host.user }));
  } catch (err) {
    const code = err instanceof SshDiagError ? err.code : 'SSH_CONNECT_FAILED';
    const hint = err instanceof Error ? err.message : String(err);
    console.log(JSON.stringify({ ok: false, errorCode: code, hint }));
    process.exitCode = 1;
  }
}

function projectConnection(home: string, loginKey: string, pinned: string) {
  let fingerprint = pinned;
  const pool = new SshPool({
    home,
    connect: (host, secret) => openClient({
      host, home, secret, connectTimeoutMs: 12_000,
      verifyHost: (key) => {
        const presented = hostKeyFingerprint(key);
        if (fingerprint && presented !== fingerprint) {
          throw new SshDiagError('HOST_KEY_UNVERIFIED', 'SSH host key changed');
        }
        fingerprint = presented;
        return true;
      },
    }),
  });
  return { pool, loginKey, get fingerprint() { return fingerprint; } };
}

type ProjectFileRequest = {
  id: number;
  host: HostEntry;
  secret: string;
  root: string;
  path: string;
  action: 'list' | 'read' | 'stat' | 'chunk';
  offset?: number;
  max_bytes: number;
  fingerprint: string;
};

function projectFileError(error: unknown): { error: string } {
  if (error instanceof SshDiagError) {
    const status = (error.cause as { code?: unknown } | undefined)?.code;
    if (error.code === 'HOST_KEY_UNVERIFIED') return { error: 'host_key_changed' };
    if (status === 2) return { error: 'not_found' };
    if (status === 3) return { error: 'permission_denied' };
    if (error.code === 'SSH_CONNECT_FAILED' || error.code === 'SSH_HANDSHAKE_TIMEOUT') {
      return { error: 'connect_failed' };
    }
  }
  return { error: 'unavailable' };
}

/** One project's private stream. Closing stdin or going idle ends the worker and its connection. */
async function runProjectFiles(): Promise<void> {
  const home = os.homedir();
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let connection: ReturnType<typeof projectConnection> | undefined;
  const requests = new Set<Promise<void>>();
  const startIdleTimer = () => setTimeout(() => input.close(), 120_000);
  let idleTimer = startIdleTimer();

  async function handle(request: ProjectFileRequest): Promise<void> {
    const { id, host, secret, root, path, action, max_bytes, offset, fingerprint: pinned } = request;
    let response;
    try {
      const loginKey = createHash('sha256').update(JSON.stringify([host, secret])).digest('hex');
      if (!connection || connection.loginKey !== loginKey || (pinned && pinned !== connection.fingerprint)) {
        connection?.pool.closeAll();
        connection = projectConnection(home, loginKey, pinned);
      }
      const active = connection;
      const result = await projectFiles(active.pool, host, secret, root, path, action, max_bytes, offset);
      response = { ...result, fingerprint: active.fingerprint };
    } catch (error) {
      response = projectFileError(error);
    }
    await new Promise<void>((resolve, reject) => {
      process.stdout.write(JSON.stringify({ id, result: response }) + '\n', (error) => error ? reject(error) : resolve());
    });
  }

  try {
    for await (const line of input) {
      clearTimeout(idleTimer);
      const request = JSON.parse(line) as ProjectFileRequest;
      const work = handle(request).catch(() => input.close()).finally(() => {
        requests.delete(work);
        if (requests.size === 0) idleTimer = startIdleTimer();
      });
      requests.add(work);
    }
    await Promise.all(requests);
  } finally {
    clearTimeout(idleTimer);
    input.close();
    connection?.pool.closeAll();
  }
}

async function runTeamToolWorker(): Promise<void> {
  const home = os.homedir();
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  type AuthorizedHost = HostEntry & { fingerprint?: string };
  const createPool = () => new SshPool({
    home,
    connect: (entry, secret) => {
      const host = entry as AuthorizedHost;
      const pinned = host.fingerprint;
      return openClient({
        host, home, secret,
        verifyHost: pinned ? (key) => {
          if (hostKeyFingerprint(key) !== pinned) {
            throw new SshDiagError('HOST_KEY_UNVERIFIED', 'SSH host key changed');
          }
          return true;
        } : undefined,
      });
    },
  });
  let pool = createPool();
  let inventory = '';
  try {
    for await (const line of input) {
      const request = JSON.parse(line) as {
        id: number; hosts: AuthorizedHost[]; target: { host: string; cwd?: string } | null;
        name: string; args: Record<string, unknown>; cwd: string;
        internalExec?: { host: string; command: string; timeoutMs: number; maxOutputBytes: number };
      };
      const nextInventory = createHash('sha256').update(JSON.stringify(request.hosts)).digest('hex');
      if (inventory !== nextInventory) {
        pool.closeAll();
        pool = createPool();
        inventory = nextInventory;
      }
      const registry = createSshToolRegistry({
        home, pool, sessionId: null, hosts: () => request.hosts,
        target: () => request.target, teamRun: true, localWorkspace: request.cwd,
      });
      const exec = request.internalExec;
      let result: ToolResult;
      if (exec) {
        const host = request.hosts.find((entry) => entry.id === exec.host);
        try {
          result = host
            ? okPayload({ ...await pool.runInternal(host, exec.command, exec) })
            : errorPayload('HOST_NOT_ALLOWED', '此运行无权使用该 SSH 主机。');
        } catch (err) {
          result = mapSshError(err);
        }
      } else {
        result = await registry.call(request.name, request.args);
      }
      process.stdout.write(JSON.stringify({ id: request.id, result }) + '\n');
    }
  } finally {
    input.close();
    pool.closeAll();
  }
}

function teamToolProxy(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const url = process.env.KWORK_TEAM_SSH_URL;
  const token = process.env.KWORK_TEAM_SSH_TOKEN;
  if (!url || !token) return Promise.resolve(errorPayload('INTERNAL', '缺少 SSH 运行授权。'));
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, args, token }),
  }).then(async (response) => {
    if (!response.ok) return errorPayload('HOST_NOT_ALLOWED', '此运行无权使用该 SSH 主机。');
    return (await response.json() as { result: ToolResult }).result;
  }).catch(() => errorPayload('SSH_CONNECT_FAILED', 'SSH 运行代理不可用。'));
}

/** Read `--flag value` from argv. */
function argValue(flag: string): string | null {
  const idx = process.argv.indexOf(flag);
  if (idx < 0 || idx + 1 >= process.argv.length) return null;
  return process.argv[idx + 1];
}

async function runServe(): Promise<void> {
  const socketPath = argValue('--socket');
  if (!socketPath) {
    console.error('[kwork_ssh] --serve requires --socket <path>');
    process.exit(2);
  }
  const home = path.resolve(argValue('--home') ?? process.env.KWORK_SSH_HOME ?? os.homedir());
  const idleRaw = argValue('--idle-exit-ms');
  const running = await startSshDaemon({
    home,
    socketPath,
    version: SSH_BUNDLE_VERSION,
    idleExitMs: idleRaw === null ? undefined : Number(idleRaw),
    log: (msg) => console.error(msg),
  });
  const shutdown = () => {
    void running.close().then(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

function main(): void {
  if (process.argv.includes('--version')) {
    printVersion();
    return;
  }
  if (process.argv.includes('--probe')) {
    void runProbe();
    return;
  }
  if (process.argv.includes('--team-tool-worker')) {
    void runTeamToolWorker().catch(() => { process.exitCode = 1; });
    return;
  }
  if (process.argv.includes('--project-files')) {
    void runProjectFiles().catch(() => { process.exitCode = 1; });
    return;
  }
  if (process.argv.includes('--serve')) {
    void runServe().catch((err) => {
      console.error(`[kwork_ssh] daemon fatal: ${String(err?.message ?? err)}`);
      process.exit(1);
    });
    return;
  }
  const overrideHome = process.env.KWORK_SSH_HOME;
  const sessionId = argValue('--session') ?? process.env.KWORK_SSH_SESSION_ID ?? null;
  const proxy = process.argv.includes('--team-proxy') ? teamToolProxy : undefined;
  void createKworkSshMcpServerStdio({ home: overrideHome, sessionId, proxy }).catch((err) => {
    console.error(`[kwork_ssh] fatal: ${String(err?.message ?? err)}`);
    process.exit(1);
  });
}

main();
