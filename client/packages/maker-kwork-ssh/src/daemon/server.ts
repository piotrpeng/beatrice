/**
 * server — the per-operator SSH helper daemon.
 *
 * One of these runs per operator, as that operator, next to the Server. It
 * owns the connection pool, so every SSH round trip the product makes — the
 * UI's file tree and terminal, and Claude's `ssh_*` tools — shares one live
 * connection per host and one writer for `~/.ssh/known_hosts.json`.
 *
 * Transport is NDJSON over a unix socket (see protocol.ts). The socket is
 * created 0600 under the operator's own state directory, so file permissions
 * are the access control: no port, nothing on the network, nothing another
 * account on the node can reach.
 *
 * Requests run concurrently. The file tree opens several directories at once
 * on first paint, and a daemon that answered them one at a time would turn
 * concurrent listings back into serial round trips.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { readHosts, type HostEntry, type SshAuth } from '../hoststore.js';
import { SshDiagError, execOnRemote, hostKeyFingerprint, makeHostVerifier } from '../ssh2/connect.js';
import { SshPool } from '../ssh2/pool.js';
import * as remotefs from '../ssh2/remotefs.js';
import { openShell, type RemoteShell } from '../ssh2/shell.js';
import { resolveHost } from '../tools/resolve.js';
import { FsStreamHub } from './fsstream.js';
import {
  encodeResponse,
  takeLines,
  type DaemonRequest,
  type DaemonResponse,
} from './protocol.js';

function editorTargetId(target: string): string {
  return createHash('sha256').update(target).digest('hex');
}

/** Exit when nothing has asked us to do anything for this long. */
export const DEFAULT_IDLE_EXIT_MS = 30 * 60_000;

export interface DaemonOptions {
  /** Operator home; `.ssh/` under it holds hosts, keys and known_hosts. */
  home: string;
  socketPath: string;
  /** Bundle version, echoed by `ping` so the Server can detect a stale binary. */
  version: string;
  /** Exit after this long with no requests. 0 disables self-exit. */
  idleExitMs?: number;
  log?: (msg: string) => void;
  /** Injectable pool for tests; production builds the real one from `home`. */
  pool?: SshPool;
}

export interface RunningDaemon {
  socketPath: string;
  close(): Promise<void>;
}

/** One client socket, plus the shells and fs subscriptions it opened. */
interface Connection {
  socket: net.Socket;
  shells: Map<string, RemoteShell>;
  nextTermId: number;
  /** Monotonic id used to attribute fs events to this connection. */
  id: number;
  /**
   * Cancels every command still running on behalf of this connection when its
   * socket closes, so a dropped UI tab does not leave `find` / `rg` orphans on
   * the customer's machine. Aborted per connection, never on request success,
   * so a normal reply does not cut off its own siblings.
   */
  abort: AbortController;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/**
 * Per-op time budget the node side attaches to the request envelope, in
 * milliseconds. The bundle never picks the number itself — when the node does
 * not send one, the callee's own conservative default applies.
 */
function timeoutMsFromRequest(req: DaemonRequest): number | undefined {
  return req.timeout_ms ? Number(req.timeout_ms) : undefined;
}

/**
 * Budget + cancellation for the SFTP-backed ops. They carry no shell to reset,
 * so the pool enforces the deadline by closing the SFTP session; the point here
 * is only that the node's per-op budget reaches it instead of being dropped.
 */
function sftpBudget(req: DaemonRequest, conn: Connection): remotefs.SftpBudget {
  return { timeoutMs: timeoutMsFromRequest(req), signal: conn.abort.signal };
}

/** Build a HostEntry from raw args — used by `probe` for unsaved hosts. */
function hostFromArgs(args: Record<string, unknown>): HostEntry {
  return {
    id: String(args.id || 'probe'),
    host: String(args.host || '').trim(),
    port: Number(args.port) || 22,
    user: String(args.user || '').trim(),
    auth: (args.auth === 'password' ? 'password' : 'key') as SshAuth,
  };
}

export class Daemon {
  private readonly pool: SshPool;
  private readonly opts: Required<Omit<DaemonOptions, 'log' | 'pool'>> & {
    log: (msg: string) => void;
  };
  private lastActivity = Date.now();
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private server: net.Server | null = null;
  private onIdleExit: (() => void) | null = null;
  private readonly fsHub: FsStreamHub;
  private nextConnId = 0;

  constructor(opts: DaemonOptions) {
    this.opts = {
      home: path.resolve(opts.home),
      socketPath: opts.socketPath,
      version: opts.version,
      idleExitMs: opts.idleExitMs ?? DEFAULT_IDLE_EXIT_MS,
      log: opts.log ?? (() => {}),
    };
    this.pool = opts.pool ?? new SshPool({ home: this.opts.home });
    this.fsHub = new FsStreamHub({
      info: (...a) => this.opts.log(['[fs]', ...a.map(String)].join(' ')),
      warn: (...a) => this.opts.log(['[fs]', ...a.map(String)].join(' ')),
    });
  }

  /** Resolve a host id/hostname against the operator's saved inventory. */
  private requireSavedHost(args: Record<string, unknown>): HostEntry {
    const name = String(args.host || '').trim();
    if (!name) throw new SshDiagError('INTERNAL', 'host required');
    const resolved = resolveHost(readHosts(this.opts.home), name);
    if (!resolved.ok) {
      throw new SshDiagError('SSH_CONNECT_FAILED', `host "${name}" is not configured`);
    }
    return resolved.entry;
  }

  /**
   * Open a pty and stream it back as pushes on the requesting connection.
   *
   * Shells are registered per connection, not globally: the terminal panel's
   * WebSocket owns one socket here, so a closed tab tears its remote pty down
   * instead of leaving it running on the customer's machine.
   */
  private async openShell(conn: Connection, args: Record<string, unknown>): Promise<unknown> {
    const host = this.requireSavedHost(args);
    const termId = String(args.term_id || '').trim() || `t${(conn.nextTermId += 1)}`;
    if (conn.shells.has(termId)) {
      throw new SshDiagError('INTERNAL', `terminal ${termId} already open`);
    }
    const shell = await openShell(
      this.pool,
      host,
      {
        cols: args.cols ? Number(args.cols) : undefined,
        rows: args.rows ? Number(args.rows) : undefined,
        cwd: args.cwd ? String(args.cwd) : undefined,
        term: args.term ? String(args.term) : undefined,
      },
      {
        onData: (chunk) =>
          this.write(conn.socket, {
            push: 'shell_data',
            termId,
            dataB64: chunk.toString('base64'),
          }),
        onExit: (code) => {
          conn.shells.delete(termId);
          this.write(conn.socket, { push: 'shell_exit', termId, code });
        },
      },
    );
    conn.shells.set(termId, shell);
    return { term_id: termId, host: host.id };
  }

  private requireShell(conn: Connection, args: Record<string, unknown>): RemoteShell {
    const termId = String(args.term_id || '').trim();
    const shell = conn.shells.get(termId);
    if (!shell) throw new SshDiagError('INTERNAL', `unknown terminal: ${termId || '(missing)'}`);
    return shell;
  }

  /** Forward one remote file-service event to the connection that subscribed. */
  private pushFsEvent(conn: Connection, hostId: string, event: string, data: unknown): void {
    this.write(conn.socket, { push: 'fs_event', host: hostId, event, data });
  }

  async dispatch(req: DaemonRequest, conn: Connection): Promise<unknown> {
    const args = asRecord(req.args);
    switch (req.op) {
      case 'ping':
        return { version: this.opts.version, connections: this.pool.size() };

      case 'probe': {
        // A probe validates credentials for a host that may not be saved yet,
        // so it takes the secret inline and does not touch the pool. `echo
        // "$SHELL"` rides the same round trip as the old bare `true` — same
        // cost, but the Server can now persist the answer onto this host's
        // record (HostEntry.loginShell) so CommandShell skips its own probe
        // later (see command-shell.ts).
        const host = hostFromArgs(args);
        const home = args.home ? path.resolve(String(args.home)) : this.opts.home;
        const verify = makeHostVerifier(home, host.host, host.port);
        let fingerprint = '';
        const result = await execOnRemote({
          host,
          home,
          secret: String(args.secret || ''),
          command: 'echo "$SHELL"',
          connectTimeoutMs: 12_000,
          label: 'probe',
          verifyHost: (key) => {
            if (!verify(key)) return false;
            fingerprint = hostKeyFingerprint(key);
            return true;
          },
        });
        return { ok: true, loginShell: result.stdout.trim() || undefined, fingerprint };
      }

      case 'exec': {
        const host = this.requireSavedHost(args);
        const command = String(args.command || '');
        if (!command.trim()) throw new SshDiagError('INTERNAL', 'command required');
        return this.pool.exec(host, command, {
          input: args.input === undefined ? undefined : String(args.input),
          maxOutputBytes: args.maxOutputBytes ? Number(args.maxOutputBytes) : undefined,
          timeoutMs: timeoutMsFromRequest(req),
          signal: conn.abort.signal,
        });
      }

      case 'fs_list':
        return remotefs.listDir(
          this.pool,
          this.requireSavedHost(args),
          String(args.path || ''),
          sftpBudget(req, conn),
        );

      case 'fs_tree':
        return remotefs.tree(this.pool, this.requireSavedHost(args), String(args.path || ''), {
          cap: args.cap ? Number(args.cap) : undefined,
          maxDepth: args.max_depth ? Number(args.max_depth) : undefined,
          timeoutMs: timeoutMsFromRequest(req),
          signal: conn.abort.signal,
        });

      case 'fs_stat':
        return remotefs.stat(
          this.pool,
          this.requireSavedHost(args),
          String(args.path || ''),
          sftpBudget(req, conn),
        );

      case 'fs_read': {
        const host = this.requireSavedHost(args);
        const path = String(args.path || '');
        const target = args.editor_target === true
          ? await remotefs.resolveEditorTarget(this.pool, host, path)
          : path;
        const result = await remotefs.readFile(this.pool, host, target, {
          maxBytes: args.max_bytes ? Number(args.max_bytes) : undefined,
        });
        return args.editor_target === true ? { ...result, path, targetId: editorTargetId(target) } : result;
      }

      case 'fs_read_chunk': {
        const chunk = await remotefs.readFileChunk(
          this.pool,
          this.requireSavedHost(args),
          String(args.path || ''),
          Number(args.offset ?? 0),
          Number(args.length ?? 0),
          sftpBudget(req, conn),
        );
        return {
          path: chunk.path,
          data_b64: chunk.data.toString('base64'),
          eof: chunk.eof,
          size: chunk.size,
          mtime: chunk.mtime,
        };
      }

      case 'fs_write': {
        const host = this.requireSavedHost(args);
        const path = String(args.path || '');
        const expected = args.expected_target_id;
        const target = expected !== undefined
          ? await remotefs.resolveEditorTarget(this.pool, host, path)
          : path;
        if (expected !== undefined && editorTargetId(target) !== expected)
          throw new SshDiagError('INTERNAL', 'file target changed; reload before saving');
        return remotefs.writeFile(this.pool, host, target, String(args.content ?? ''));
      }

      case 'fs_write_chunk':
        return remotefs.writeFileChunk(
          this.pool,
          this.requireSavedHost(args),
          String(args.path || ''),
          Buffer.from(String(args.data_b64 ?? ''), 'base64'),
          Number(args.offset ?? 0),
          Boolean(args.last),
          sftpBudget(req, conn),
        );

      case 'fs_mkdir':
        return remotefs.mkdirp(this.pool, this.requireSavedHost(args), String(args.path || ''));

      case 'fs_rename':
        return remotefs.renameEntry(
          this.pool,
          this.requireSavedHost(args),
          String(args.path || ''),
          String(args.to || ''),
          sftpBudget(req, conn),
        );

      case 'fs_delete':
        return remotefs.deleteEntry(
          this.pool,
          this.requireSavedHost(args),
          String(args.path || ''),
          sftpBudget(req, conn),
        );

      case 'fs_grep':
        return remotefs.grep(
          this.pool,
          this.requireSavedHost(args),
          String(args.path || ''),
          String(args.pattern || ''),
          {
            maxMatches: args.max_matches ? Number(args.max_matches) : undefined,
            timeoutMs: timeoutMsFromRequest(req),
            signal: conn.abort.signal,
          },
        );

      case 'fs_watch_start': {
        const host = this.requireSavedHost(args);
        await this.fsHub.watchStart(
          conn.id,
          this.pool,
          host,
          String(args.path || ''),
          (hostId, event, data) => this.pushFsEvent(conn, hostId, event, data),
          { hideMetaFiles: args.hide_meta_files === undefined ? undefined : Boolean(args.hide_meta_files) },
        );
        return { ok: true };
      }

      case 'fs_watch_stop': {
        this.fsHub.watchStop(conn.id, this.requireSavedHost(args), String(args.path || ''));
        return { ok: true };
      }

      case 'fs_search_start': {
        const host = this.requireSavedHost(args);
        const searchId = await this.fsHub.searchStart(
          conn.id,
          this.pool,
          host,
          {
            path: String(args.path || ''),
            query: String(args.query || ''),
            caseSensitive: args.case_sensitive === undefined ? undefined : Boolean(args.case_sensitive),
            maxMatches: args.max_matches ? Number(args.max_matches) : undefined,
          },
          (hostId, event, data) => this.pushFsEvent(conn, hostId, event, data),
        );
        return { searchId };
      }

      case 'fs_search_cancel': {
        await this.fsHub.searchCancel(
          conn.id,
          this.requireSavedHost(args),
          String(args.search_id || ''),
        );
        return { ok: true };
      }

      case 'shell_open':
        return this.openShell(conn, args);

      case 'shell_data':
        this.requireShell(conn, args).write(
          Buffer.from(String(args.data_b64 || ''), 'base64').toString('utf8'),
        );
        return { ok: true };

      case 'shell_resize':
        this.requireShell(conn, args).resize(Number(args.cols) || 80, Number(args.rows) || 24);
        return { ok: true };

      case 'shell_close': {
        const termId = String(args.term_id || '').trim();
        conn.shells.get(termId)?.close();
        conn.shells.delete(termId);
        return { closed: true };
      }

      case 'release': {
        this.pool.release(String(args.host || '').trim());
        return { released: true };
      }

      default:
        throw new SshDiagError('INTERNAL', `unknown op: ${String(req.op)}`);
    }
  }

  private async handleLine(conn: Connection, line: string): Promise<void> {
    const socket = conn.socket;
    let req: DaemonRequest;
    try {
      req = JSON.parse(line) as DaemonRequest;
    } catch {
      this.write(socket, { id: 0, ok: false, code: 'INVALID_ARGS', message: 'request is not JSON' });
      return;
    }
    this.lastActivity = Date.now();
    try {
      const data = await this.dispatch(req, conn);
      this.write(socket, { id: req.id, ok: true, data });
    } catch (err) {
      // Preserve the remote daemon's own error code (e.g. RG_UNAVAILABLE from
      // file-service), then ssh diagnostics, then a generic fallback — the
      // desktop maps these codes to user-facing copy.
      const rpcCode = (err as { code?: unknown })?.code;
      const code =
        err instanceof SshDiagError
          ? err.code
          : typeof rpcCode === 'string' && rpcCode
            ? rpcCode
            : 'INTERNAL';
      const message = err instanceof Error ? err.message : String(err);
      this.write(socket, { id: req.id, ok: false, code, message });
    } finally {
      this.lastActivity = Date.now();
    }
  }

  private write(socket: net.Socket, res: DaemonResponse): void {
    if (socket.destroyed) return;
    socket.write(encodeResponse(res));
  }

  private onConnection(socket: net.Socket): void {
    socket.setEncoding('utf8');
    const conn: Connection = {
      socket,
      shells: new Map(),
      nextTermId: 0,
      id: (this.nextConnId += 1),
      abort: new AbortController(),
    };
    let buffer = '';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const { lines, rest } = takeLines(buffer);
      buffer = rest;
      // Deliberately not awaited: concurrent requests must not serialize.
      for (const line of lines) void this.handleLine(conn, line);
    });
    socket.on('error', () => socket.destroy());
    // Shells belong to the connection that opened them: closing the terminal
    // tab closes its WebSocket, closes this socket, and kills the remote pty
    // instead of leaving it running on the customer's machine. Watch
    // subscriptions are the same: the socket closing drops this connection's
    // holds, and the remote watcher stops once its last subscriber is gone.
    // In-flight one-shot commands are the third hold: abort cancels each exec
    // channel so no `find` / `rg` outlives the request that started it.
    socket.on('close', () => {
      for (const shell of conn.shells.values()) shell.close();
      conn.shells.clear();
      this.fsHub.releaseConnection(conn.id);
      conn.abort.abort();
    });
  }

  async listen(): Promise<RunningDaemon> {
    const { socketPath } = this.opts;
    await fs.promises.mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    await removeStaleSocket(socketPath);

    const server = net.createServer((socket) => this.onConnection(socket));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    // The socket file is the access control; nothing else may reach it.
    await fs.promises.chmod(socketPath, 0o600);
    this.opts.log(`[kwork_ssh] daemon listening on ${socketPath}`);

    if (this.opts.idleExitMs > 0) {
      this.idleTimer = setInterval(() => {
        if (Date.now() - this.lastActivity < this.opts.idleExitMs) return;
        this.opts.log('[kwork_ssh] daemon idle, exiting');
        void this.close().then(() => this.onIdleExit?.());
      }, 60_000);
      this.idleTimer.unref?.();
    }

    return {
      socketPath,
      close: () => this.close(),
    };
  }

  /** Called when the idle timer decides to shut the process down. */
  setIdleExitHandler(fn: () => void): void {
    this.onIdleExit = fn;
  }

  async close(): Promise<void> {
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    this.fsHub.closeAll();
    this.pool.closeAll();
    const server = this.server;
    this.server = null;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await fs.promises.rm(this.opts.socketPath, { force: true }).catch(() => {});
  }
}

/**
 * Remove a socket file left behind by a crashed daemon — but only after
 * proving nobody is listening on it, so we never unlink a live daemon's
 * socket out from under it.
 */
async function removeStaleSocket(socketPath: string): Promise<void> {
  const exists = await fs.promises
    .stat(socketPath)
    .then(() => true)
    .catch(() => false);
  if (!exists) return;

  const live = await new Promise<boolean>((resolve) => {
    const probe = net.connect(socketPath);
    const done = (result: boolean) => {
      probe.destroy();
      resolve(result);
    };
    probe.once('connect', () => done(true));
    probe.once('error', () => done(false));
    probe.setTimeout(1_000, () => done(false));
  });
  if (live) {
    throw new Error(`another kwork_ssh daemon is already listening on ${socketPath}`);
  }
  await fs.promises.rm(socketPath, { force: true });
}

/** Start the daemon and resolve once it is accepting connections. */
export async function startSshDaemon(opts: DaemonOptions): Promise<RunningDaemon> {
  const daemon = new Daemon(opts);
  const running = await daemon.listen();
  daemon.setIdleExitHandler(() => process.exit(0));
  return running;
}
