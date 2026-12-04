/**
 * fileservice/lifecycle.ts — per-host RPC daemon connection, feature flag, and
 * pidfile-based orphan cleanup.
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { HostEntry } from '../hoststore.js';
import type { SshPool } from '../ssh2/pool.js';
import { shellQuote } from '../target.js';
import { FileServiceClient, FileServiceRpcError } from './client.js';
import { ensureInstalled } from './install.js';
import { FILE_SERVICE_BUNDLE_VERSION } from './protocol.js';

export type Transport = 'rpc' | 'shell' | 'sftp';

const BACKOFF_MS = 30_000;
const FS_HOME_DIR = '.kwork-fs';
const BUNDLE_FILENAME = 'file-service.mjs';
const PIDFILE_STEM = 'file-service';

/**
 * This process's owner token. The Server's per-operator helper daemon and every
 * session's kwork_ssh MCP process run as the same remote user and each start
 * their own file-service on the host; a shared pidfile let each one reap the
 * other's live daemon as an "orphan" on every reconnect. Each process now owns
 * its own pidfile, and orphan cleanup only ever touches that one. Daemons of a
 * process that died exit by themselves on stdin EOF when its SSH channel closes.
 */
const OWNER_TOKEN = randomBytes(6).toString('hex');

/** This process's pidfile next to the installed bundle (`file-service.<token>.pid`). */
export function ownedPidfilePath(pidfilePath: string): string {
  return pidfilePath.replace(/\.pid$/, `.${OWNER_TOKEN}.pid`);
}

type ExecStream = Awaited<ReturnType<SshPool['execStream']>>;

interface CachedClient {
  client: FileServiceClient;
  stream: ExecStream;
}

interface HostFsState {
  failAt: number;
  /** First CHANNEL_CLOSED / process death: next get skips backoff. */
  allowImmediateRetry: boolean;
}

/** Remote file service is always attempted; an unreachable host falls back to shell. */
const cache = new Map<string, CachedClient>();
const hostState = new Map<string, HostFsState>();
const connecting = new Map<string, Promise<FileServiceClient | null>>();

export function resetFileserviceState(): void {
  for (const [hostId, entry] of cache) {
    cache.delete(hostId);
    disposeCached(entry);
  }
  hostState.clear();
  connecting.clear();
}

function disposeCached(entry: CachedClient): void {
  try {
    entry.client.dispose();
  } catch {
    /* already gone */
  }
  try {
    entry.stream.kill();
  } catch {
    /* already gone */
  }
}

function stateFor(hostId: string): HostFsState {
  let state = hostState.get(hostId);
  if (!state) {
    state = { failAt: 0, allowImmediateRetry: false };
    hostState.set(hostId, state);
  }
  return state;
}

function inBackoff(hostId: string): boolean {
  const state = hostState.get(hostId);
  if (!state || state.allowImmediateRetry) return false;
  if (!state.failAt) return false;
  return Date.now() - state.failAt < BACKOFF_MS;
}

function recordBackoff(hostId: string): void {
  const state = stateFor(hostId);
  state.failAt = Date.now();
  state.allowImmediateRetry = false;
}

function dropCached(hostId: string): CachedClient | undefined {
  const entry = cache.get(hostId);
  if (entry) {
    cache.delete(hostId);
    disposeCached(entry);
  }
  return entry;
}

/**
 * RPC process died or the channel closed. Drop the cached client. The first
 * death allows an immediate reconnect; a second failure starts the 30s backoff.
 */
export function markRpcDead(hostId: string): void {
  const hadCache = cache.has(hostId);
  dropCached(hostId);
  const state = stateFor(hostId);
  // onClose and the in-flight request can both see the same death; do not
  // treat the second notification as a failed reconnect.
  if (!hadCache && state.allowImmediateRetry && !state.failAt) return;
  if (state.allowImmediateRetry) {
    state.failAt = Date.now();
    state.allowImmediateRetry = false;
    return;
  }
  state.failAt = 0;
  state.allowImmediateRetry = true;
}

function quotePidfilePath(pidfilePath: string): string {
  const trimmed = String(pidfilePath ?? '').trim();
  // Allow `$HOME/...` to expand on the remote; absolute paths are quoted.
  if (!trimmed || trimmed.includes('$')) return trimmed || shellQuote('');
  return shellQuote(trimmed);
}

/**
 * Kill the process named by a pidfile, but only after confirming it is still
 * ours (cmdline contains `identityNeedle`). Uses `break`, never `exit`, so the
 * block can be inlined into a larger bash script.
 */
function buildPidfileKillBlock(pidfileExpr: string, quotedNeedle: string): string {
  return [
    `if [ -f ${pidfileExpr} ]; then`,
    `  PID=$(cat ${pidfileExpr} 2>/dev/null || true)`,
    `  case "$PID" in`,
    `    *[!0-9]*|'') ;;`,
    `    *) if kill -0 "$PID" 2>/dev/null && (ps -p "$PID" -o command= 2>/dev/null | grep -F -- ${quotedNeedle} || grep -aq -- ${quotedNeedle} /proc/$PID/cmdline 2>/dev/null); then`,
    `         kill "$PID" >/dev/null 2>&1 || true`,
    `         for i in $(seq 1 15); do`,
    `           kill -0 "$PID" 2>/dev/null || break`,
    `           sleep 0.2`,
    `         done`,
    `         if kill -0 "$PID" 2>/dev/null; then`,
    `           kill -9 "$PID" >/dev/null 2>&1 || true`,
    `           for i in $(seq 1 10); do`,
    `             kill -0 "$PID" 2>/dev/null || break`,
    `             sleep 0.2`,
    `           done`,
    `         fi`,
    `       fi ;;`,
    `  esac`,
    `fi`,
  ].join('\n');
}

export function buildOrphanCleanupScript(opts: {
  pidfilePath: string;
  identityNeedle: string;
}): string {
  const needle = String(opts.identityNeedle ?? '');
  const quotedNeedle = shellQuote(needle);
  return buildPidfileKillBlock(quotePidfilePath(opts.pidfilePath), quotedNeedle);
}

export function buildUninstallScript(): string {
  const quotedNeedle = shellQuote(BUNDLE_FILENAME);
  const killBlock = buildPidfileKillBlock('"$pidfile"', quotedNeedle);
  return [
    `for pidfile in "$HOME/${FS_HOME_DIR}"/*/${PIDFILE_STEM}*.pid; do`,
    `  [ -f "$pidfile" ] || continue`,
    killBlock,
    'done',
    `rm -rf "$HOME/${FS_HOME_DIR}"`,
  ].join('\n');
}

function identityNeedleFor(installed: { bundlePath: string; bundleVersion?: string }): string {
  const bundlePath = String(installed.bundlePath ?? '').trim();
  if (bundlePath.includes(BUNDLE_FILENAME)) return bundlePath;
  if (bundlePath) return `${bundlePath.replace(/\/+$/, '')}/${BUNDLE_FILENAME}`;
  const version = installed.bundleVersion || FILE_SERVICE_BUNDLE_VERSION;
  return `${FS_HOME_DIR}/${version}/${BUNDLE_FILENAME}`;
}

function readBundleBytes(opts?: { bundleBytes?: Buffer }): Buffer | null {
  if (opts?.bundleBytes && opts.bundleBytes.length > 0) return opts.bundleBytes;
  try {
    const candidate = path.join(path.dirname(process.argv[1] || ''), BUNDLE_FILENAME);
    return fs.readFileSync(candidate);
  } catch {
    return null;
  }
}

/**
 * `force=true` on the retry only: `ensureInstalled` already probes the
 * bundle's own reported version and re-uploads on a mismatch before this
 * ever spawns a daemon, so a schema mismatch at handshake time should only
 * happen for a residual race (the file changed between that probe and this
 * connect). One forced re-upload + reconnect covers that; capped at one so
 * a host that can never agree on a schema falls back to the normal 30s
 * backoff instead of looping forever.
 */
async function connectFresh(
  pool: SshPool,
  host: HostEntry,
  opts?: { bundleBytes?: Buffer },
  forceReinstall = false,
): Promise<FileServiceClient | null> {
  const bundleBytes = readBundleBytes(opts);
  if (!bundleBytes) {
    recordBackoff(host.id);
    return null;
  }

  let installed: Awaited<ReturnType<typeof ensureInstalled>>;
  try {
    installed = await ensureInstalled(pool, host, {
      bundleVersion: FILE_SERVICE_BUNDLE_VERSION,
      bundleBytes,
      force: forceReinstall,
    });
  } catch {
    recordBackoff(host.id);
    return null;
  }

  try {
    await pool.exec(
      host,
      buildOrphanCleanupScript({
        pidfilePath: ownedPidfilePath(installed.pidfilePath),
        identityNeedle: identityNeedleFor(installed),
      }),
    );
  } catch {
    recordBackoff(host.id);
    return null;
  }

  const command =
    `KWORK_FS_PIDFILE=${shellQuote(ownedPidfilePath(installed.pidfilePath))} ` +
    `${shellQuote(installed.nodeBin)} ${shellQuote(installed.bundlePath)}`;

  let stream: ExecStream;
  try {
    stream = await pool.execStream(host, command);
  } catch {
    recordBackoff(host.id);
    return null;
  }

  const client = new FileServiceClient({ stream });
  stream.onClose(() => {
    const current = cache.get(host.id);
    if (current?.client === client) markRpcDead(host.id);
  });

  try {
    await client.connect();
    if (client.isDead) throw new Error('dead after handshake');
  } catch (err) {
    try {
      stream.kill();
    } catch {
      /* already gone */
    }
    try {
      client.dispose();
    } catch {
      /* already gone */
    }
    if (!forceReinstall && err instanceof FileServiceRpcError && err.code === 'SCHEMA_MISMATCH') {
      return connectFresh(pool, host, opts, true);
    }
    recordBackoff(host.id);
    return null;
  }

  const state = stateFor(host.id);
  state.failAt = 0;
  state.allowImmediateRetry = false;
  cache.set(host.id, { client, stream });
  return client;
}

export async function getFileServiceClient(
  pool: SshPool,
  host: HostEntry,
  opts?: { bundleBytes?: Buffer },
): Promise<FileServiceClient | null> {
  const cached = cache.get(host.id);
  if (cached) {
    if (!cached.client.isDead) return cached.client;
    cache.delete(host.id);
    disposeCached(cached);
    markRpcDead(host.id);
  }

  if (inBackoff(host.id)) return null;

  const pending = connecting.get(host.id);
  if (pending) return pending;

  const attempt = (async () => {
    try {
      return await connectFresh(pool, host, opts);
    } catch {
      recordBackoff(host.id);
      return null;
    }
  })().finally(() => {
    connecting.delete(host.id);
  });
  connecting.set(host.id, attempt);
  return attempt;
}

export async function uninstallRemoteFileService(pool: SshPool, host: HostEntry): Promise<void> {
  dropCached(host.id);
  hostState.delete(host.id);
  connecting.delete(host.id);
  await pool.exec(host, buildUninstallScript());
}
