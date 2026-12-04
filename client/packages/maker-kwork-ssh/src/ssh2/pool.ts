/**
 * pool — keep one live SSH connection per host, shared by every consumer in
 * this process (the daemon's UI-facing ops and the MCP tools alike).
 *
 * Why this exists: a file tree issues one round trip per directory, and a
 * `connect → auth → run → close` cycle per directory means a TCP handshake
 * plus a key exchange for every folder the user clicks. The pool collapses
 * that to one handshake per host, so only the round-trip latency remains.
 *
 * Shape:
 *   - one ssh2 `Client` per host id, opened lazily, reused until idle
 *   - one SFTP session per client, also lazy and reused (opening an SFTP
 *     channel is itself a round trip; several concurrent SFTP requests
 *     multiplex over the same channel just fine)
 *   - concurrent `acquire` for the same host dedupes onto one connect
 *   - a dead connection is evicted and the operation retried once, so a
 *     silently-dropped socket surfaces as a slow success, not an error
 *   - idle connections are reaped so we don't hold sockets on hosts nobody
 *     is using
 *
 * Single writer: routing every consumer through one pool in one process also
 * means one writer for `$HOME/.ssh/known_hosts.json`.
 */

import type { Client, SFTPWrapper } from 'ssh2';

import type { HostEntry } from '../hoststore.js';
import { CommandShell } from './command-shell.js';
import {
  SshDiagError,
  openClient,
  openExecStream,
  runExec,
  withPosixShell,
  type ExecStreamHandle,
  type SshExecResult,
} from './connect.js';

/** Close a connection after this long with no in-flight operations. */
export const DEFAULT_IDLE_MS = 5 * 60_000;
/** How often the reaper looks for idle connections. */
const REAP_INTERVAL_MS = 30_000;

/**
 * Floor on one SFTP operation's wall clock, applied when the caller names no
 * budget. ssh2's SFTP has no per-request timeout, so without this a request the
 * peer never answers sits forever — an MCP caller (`ssh_download` /
 * `ssh_upload`) that never receives a node envelope would hang with no way out.
 * The node's own per-op budget always wins when present, and it is the smaller
 * of the two for the chunk ops (60s).
 */
export const DEFAULT_SFTP_OP_TIMEOUT_MS = 120_000;

/**
 * Ceiling for a whole-file transfer driven by an MCP tool (`ssh_upload` /
 * `ssh_download`), which no node envelope budgets. Same as host_upload /
 * host_download: under the 10-minute tool-call limit of both Claude and Codex,
 * so the transfer is stopped and its temp file cleaned up before the agent
 * gives up on the call and moves on.
 */
export const SFTP_TRANSFER_TIMEOUT_MS = 540_000;

interface PoolEntry {
  client: Client;
  sftp: SFTPWrapper | null;
  sftpPending: Promise<SFTPWrapper> | null;
  /** Long-lived shell for `run`, opened on first use. */
  shell: CommandShell | null;
  /**
   * Second long-lived shell, for internal commands (`runInternal`).
   *
   * Kept separate from `shell` on purpose: `shell` belongs to the user's
   * `ssh_exec` and must keep its `cd`/`export` state, so a slow internal walk
   * must never queue behind — or bleed into — it. This one is stateless: every
   * command arrives already wrapped in `sh -c` (see `withPosixShell`), so the
   * script's own `cd` / `exit` stay inside that subshell.
   */
  internalShell: CommandShell | null;
  /** Set synchronously while an internal command occupies `internalShell`. */
  internalBusy: boolean;
  /** Live exec-stream channels (file-service daemon). Evict kills them. */
  execStreams: Set<ExecStreamHandle>;
  /** Operations currently running on this connection. */
  inFlight: number;
  lastUsed: number;
  /** Set once the connection is known dead; never handed out again. */
  dead: boolean;
}

export interface SshPoolOptions {
  /** Operator home whose `.ssh/` holds hosts, keys and known_hosts. */
  home: string;
  idleMs?: number;
  connectTimeoutMs?: number;
  /** Injectable clock so tests don't sleep. */
  now?: () => number;
  /** Injectable connect, so tests can run the pool without a real host. */
  connect?: (host: HostEntry, secret?: string) => Promise<Client>;
}

/**
 * sshd refused to open another channel on a healthy connection — `MaxSessions`
 * (default 10) is full. Distinct from a lost connection in both directions:
 * the connection must NOT be evicted, and the command definitively never
 * started, so waiting for a free slot is safe.
 */
function isChannelExhausted(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /channel open failure|open failed|resource shortage|administratively prohibited/i.test(
    msg,
  );
}

/** Thrown operations get one retry; this marks the ones worth retrying. */
function isConnectionLost(err: unknown): boolean {
  if (isChannelExhausted(err)) return false;
  if (err instanceof SshDiagError) {
    // Auth and host-key failures are terminal — retrying just fails slower.
    return err.code === 'SSH_CONNECT_FAILED';
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /not connected|closed|ECONNRESET|EPIPE/i.test(msg);
}

/** How long to wait between attempts when every channel slot is taken. */
const CHANNEL_RETRY_MS = 100;
/** Cap on waiting for a slot, so a saturated host fails loudly, not silently. */
const CHANNEL_WAIT_BUDGET_MS = 30_000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class SshPool {
  private readonly entries = new Map<string, PoolEntry>();
  private readonly pending = new Map<string, Promise<PoolEntry>>();
  /** Hosts whose user shell has run a command, so a later fresh one counts as a reset. */
  private readonly shellUsed = new Set<string>();
  /** Tail of each host's shell queue, so `run` calls take turns. */
  private readonly shellQueue = new Map<string, Promise<void>>();
  private readonly opts: Required<SshPoolOptions>;
  private reaper: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(opts: SshPoolOptions) {
    this.opts = {
      home: opts.home,
      idleMs: opts.idleMs ?? DEFAULT_IDLE_MS,
      connectTimeoutMs: opts.connectTimeoutMs ?? 20_000,
      now: opts.now ?? (() => Date.now()),
      connect:
        opts.connect ??
        ((host, secret) =>
          openClient({
            host,
            home: opts.home,
            secret,
            connectTimeoutMs: opts.connectTimeoutMs ?? 20_000,
          })),
    };
  }

  /** Live connection count — for tests and status reporting. */
  size(): number {
    return this.entries.size;
  }

  private startReaper(): void {
    if (this.reaper || this.closed) return;
    this.reaper = setInterval(() => this.reapIdle(), REAP_INTERVAL_MS);
    // Never hold the process open just to reap.
    this.reaper.unref?.();
  }

  private reapIdle(): void {
    const now = this.opts.now();
    for (const [key, entry] of [...this.entries]) {
      if (entry.inFlight > 0) continue;
      if (now - entry.lastUsed < this.opts.idleMs) continue;
      this.evict(key, entry);
    }
    if (this.entries.size === 0 && this.reaper) {
      clearInterval(this.reaper);
      this.reaper = null;
    }
  }

  private evict(key: string, entry: PoolEntry): void {
    entry.dead = true;
    if (this.entries.get(key) === entry) this.entries.delete(key);
    entry.shell?.close();
    entry.shell = null;
    entry.internalShell?.close();
    entry.internalShell = null;
    for (const handle of entry.execStreams) {
      try {
        handle.kill();
      } catch {
        /* already gone */
      }
    }
    entry.execStreams.clear();
    try {
      entry.client.end();
    } catch {
      // Already gone; nothing to unwind.
    }
  }

  private async connect(host: HostEntry, secret?: string): Promise<PoolEntry> {
    const client = await this.opts.connect(host, secret);
    // Nagle is catastrophic here and invisible in a throughput test. Our
    // traffic is small request/response pairs, so the kernel holds each write
    // waiting for a delayed ACK: measured against a host 0.4ms away, a command
    // took 42ms with Nagle on and 0.8ms with it off. That is the difference
    // between "the remote session feels slow" and "it doesn't".
    const withNoDelay = client as Client & { setNoDelay?: (on: boolean) => void };
    if (typeof withNoDelay.setNoDelay === 'function') withNoDelay.setNoDelay(true);
    const entry: PoolEntry = {
      client,
      sftp: null,
      sftpPending: null,
      shell: null,
      internalShell: null,
      internalBusy: false,
      execStreams: new Set(),
      inFlight: 0,
      lastUsed: this.opts.now(),
      dead: false,
    };
    const drop = () => {
      entry.dead = true;
      entry.sftp = null;
      entry.sftpPending = null;
      entry.shell?.close();
      entry.shell = null;
      entry.internalShell?.close();
      entry.internalShell = null;
      if (this.entries.get(host.id) === entry) this.entries.delete(host.id);
    };
    client.on('close', drop);
    client.on('end', drop);
    client.on('error', drop);
    return entry;
  }

  private async acquire(host: HostEntry, secret?: string): Promise<PoolEntry> {
    if (this.closed) throw new SshDiagError('INTERNAL', 'ssh pool is closed');
    const existing = this.entries.get(host.id);
    if (existing && !existing.dead) return existing;

    const inflight = this.pending.get(host.id);
    if (inflight) return inflight;

    const attempt = this.connect(host, secret)
      .then((entry) => {
        if (this.closed) {
          entry.client.end();
          throw new SshDiagError('INTERNAL', 'ssh pool is closed');
        }
        this.entries.set(host.id, entry);
        this.startReaper();
        return entry;
      })
      .finally(() => {
        this.pending.delete(host.id);
      });
    this.pending.set(host.id, attempt);
    return attempt;
  }

  /**
   * Run `fn` against a pooled connection. A connection that turns out to be
   * dead is evicted and the whole operation retried once on a fresh one.
   */
  async withClient<T>(
    host: HostEntry,
    fn: (client: Client, entry: { sftp(): Promise<SFTPWrapper> }) => Promise<T>,
    secret?: string,
    opts: { retryOnConnectionLost?: boolean } = {},
  ): Promise<T> {
    // A dead connection is still always evicted; `retryOnConnectionLost: false`
    // only stops us from re-running `fn` on the fresh one (see `exec`).
    const maxAttempts = opts.retryOnConnectionLost === false ? 1 : 2;
    let lastErr: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const entry = await this.acquire(host, secret);
      entry.inFlight += 1;
      try {
        return await fn(entry.client, { sftp: () => this.sftpFor(entry) });
      } catch (err) {
        lastErr = err;
        if (entry.dead || isConnectionLost(err)) {
          this.evict(host.id, entry);
          continue;
        }
        throw err;
      } finally {
        entry.inFlight -= 1;
        entry.lastUsed = this.opts.now();
      }
    }
    throw lastErr;
  }

  /** Lazily open (and then reuse) this connection's SFTP session. */
  private sftpFor(entry: PoolEntry): Promise<SFTPWrapper> {
    if (entry.sftp) return Promise.resolve(entry.sftp);
    if (entry.sftpPending) return entry.sftpPending;
    const pending = new Promise<SFTPWrapper>((resolve, reject) => {
      entry.client.sftp((err, sftp) => {
        if (err) {
          reject(new SshDiagError('SSH_CONNECT_FAILED', String(err?.message ?? err)));
          return;
        }
        entry.sftp = sftp;
        sftp.on('close', () => {
          entry.sftp = null;
          entry.sftpPending = null;
        });
        resolve(sftp);
      });
    }).finally(() => {
      entry.sftpPending = null;
    });
    entry.sftpPending = pending;
    return pending;
  }

  /**
   * Run a command in this host's long-lived shell — the fast path, and the one
   * that keeps `cd` / `export` / `source venv/bin/activate` alive between
   * calls (see command-shell.ts for the measurements).
   *
   * Calls are serialized per host: one shell means one command at a time, the
   * same shape as Claude Code's own Bash tool. That is deliberate — a second
   * path (a fallback exec channel) would run without the state the first one
   * set up, and "did my `export` apply?" is exactly the kind of question a
   * tool should never leave open. Commands that must overlap are backgrounded
   * with `&`, which now survives because the shell does.
   *
   * `ssh_glob` / `ssh_grep` stay on `exec` for that reason: they are internal,
   * must not queue behind somebody's five minute build, and have no business
   * seeing a `cd` a user command left behind.
   */
  async run(
    host: HostEntry,
    command: string,
    opts: { cwd?: string; forceCwd?: boolean; input?: string; timeoutMs?: number; secret?: string } = {},
  ): Promise<SshExecResult & { shellReset: boolean }> {
    const entry = await this.acquire(host, opts.secret);
    if (!entry.shell) entry.shell = new CommandShell(entry.client, host.loginShell);
    const shell = entry.shell;
    // Chain onto whatever is already queued for this host. Failures are
    // absorbed so one command's error cannot break the queue for the next.
    const turn = this.shellQueue.get(host.id) ?? Promise.resolve();
    const mine = turn.then(async () => {
      entry.inFlight += 1;
      try {
        const { freshShell, ...result } = await shell.run(command, {
          cwd: opts.cwd,
          forceCwd: opts.forceCwd,
          input: opts.input,
          timeoutMs: opts.timeoutMs,
        });
        // The shell can be replaced silently — idle reap, a dropped
        // connection — so the caller must be told its state is gone.
        const shellReset = freshShell && this.shellUsed.has(host.id);
        this.shellUsed.add(host.id);
        return { ...result, shellReset };
      } catch (err) {
        // The shell failing to open at all means this connection can no
        // longer hand out a session channel — retrying the same shell on it
        // would just fail again. Replace the whole connection so the next
        // call gets a clean one. A command that merely ran long leaves
        // `brokenOpen` false: that shell is fine, only this command timed out.
        if (shell.brokenOpen) this.evict(host.id, entry);
        throw err;
      } finally {
        entry.inFlight -= 1;
        entry.lastUsed = this.opts.now();
      }
    });
    this.shellQueue.set(
      host.id,
      mine.then(
        () => undefined,
        () => undefined,
      ),
    );
    return mine;
  }

  /**
   * Run an internal command (a tool's own script: tree, grep, mkdir, read …)
   * on this host's internal shell, so a repeated small command costs a write
   * (~14ms) instead of a fresh exec channel (~128ms, mostly session setup).
   *
   * Two rules make sharing one shell across callers safe:
   *
   * - The command is always wrapped with `withPosixShell` first. That gives it
   *   a real `sh` (a tcsh account would otherwise reparse the script) AND a
   *   subshell to absorb its own `cd` / `exit 66` — so no internal command can
   *   leave state behind for the next one. This shell is therefore stateless,
   *   unlike `run`'s user shell.
   * - Only one command runs at a time. An agent fires tool calls concurrently,
   *   so when the shell is already busy the command falls back to a dedicated
   *   exec channel: it runs in parallel instead of queueing behind a slow walk,
   *   and the worst case is exactly the old per-call cost, never worse.
   *
   * `signal` (the desktop's `fs_tree` / `fs_grep` abort) tears the internal
   * shell down the same way a timeout does — cheap, since the next call opens a
   * fresh one. It canNOT be honored by the fallback channel, which is already
   * cancellable on its own.
   */
  async runInternal(
    host: HostEntry,
    command: string,
    opts: {
      /**
       * Text piped to the command's stdin. Deliberately `string` only: the
       * shell path feeds it through a heredoc, so binary input has no place
       * here — use `exec` (which takes a Buffer) or SFTP for that.
       */
      input?: string;
      maxOutputBytes?: number;
      timeoutMs?: number;
      secret?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<SshExecResult> {
    if (opts.signal?.aborted) {
      throw new SshDiagError('EXEC_TIMEOUT', 'command aborted (client disconnected)');
    }
    const entry = await this.acquire(host, opts.secret);
    // Synchronous check-and-set: no `await` may sit between the test and the
    // flag, or two concurrent callers both see "idle" and one hits the shell's
    // own "busy" guard. (CommandShell sets its `pending` only after `await
    // open()`, so its `busy` getter cannot be used for this.)
    if (entry.internalBusy || entry.dead) {
      return this.exec(host, command, {
        input: opts.input,
        maxOutputBytes: opts.maxOutputBytes,
        timeoutMs: opts.timeoutMs,
        secret: opts.secret,
        signal: opts.signal,
      });
    }
    entry.internalBusy = true;
    entry.inFlight += 1;
    try {
      if (!entry.internalShell) {
        entry.internalShell = new CommandShell(entry.client, host.loginShell);
      }
      const shell = entry.internalShell;
      try {
        return await shell.run(withPosixShell(command), {
          input: opts.input,
          timeoutMs: opts.timeoutMs,
          maxOutputBytes: opts.maxOutputBytes,
          signal: opts.signal,
        });
      } catch (err) {
        // A shell that cannot even open means the connection is spent; replace
        // it. A command that merely aborted/timed out leaves the shell healthy
        // in fact but already dropped, so the next call reopens it.
        if (shell.brokenOpen) this.evict(host.id, entry);
        throw err;
      }
    } finally {
      entry.internalBusy = false;
      entry.inFlight -= 1;
      entry.lastUsed = this.opts.now();
    }
  }

  /**
   * Convenience: run one command on a dedicated exec channel.
   *
   * `command` is a POSIX shell script (see `withPosixShell`); it is wrapped so
   * a tcsh/csh/fish account cannot reparse it under its own shell.
   *
   * Deliberately never retried. When a connection drops mid-command we cannot
   * tell whether the remote already ran it, so a transparent retry could
   * execute `git push` or `npm install` twice and report one success. Reading a
   * directory is safe to repeat; running a command is not. The caller gets the
   * connection error and decides.
   */
  async exec(
    host: HostEntry,
    command: string,
    opts: {
      input?: string | Buffer;
      maxOutputBytes?: number;
      timeoutMs?: number;
      secret?: string;
      /**
       * Cancellation from the requester (e.g. its daemon socket closed). An
       * already-aborted signal fails before any channel is acquired so a dead
       * caller does not even open one.
       */
      signal?: AbortSignal;
    } = {},
  ): Promise<SshExecResult> {
    if (opts.signal?.aborted) {
      throw new SshDiagError('EXEC_TIMEOUT', 'command aborted (client disconnected)');
    }
    // Real clock: `now` is injectable for the reaper's tests, and a frozen
    // clock here would turn a saturated host into an infinite loop.
    const waitBudgetMs = Math.min(opts.timeoutMs ?? CHANNEL_WAIT_BUDGET_MS, CHANNEL_WAIT_BUDGET_MS);
    const waitUntil = Date.now() + waitBudgetMs;
    for (;;) {
      try {
        return await this.withClient(
          host,
          (client) =>
            runExec(client, withPosixShell(command), {
              input: opts.input,
              maxOutputBytes: opts.maxOutputBytes,
              timeoutMs: opts.timeoutMs,
              signal: opts.signal,
            }),
          opts.secret,
          { retryOnConnectionLost: false },
        );
      } catch (err) {
        // Sharing one connection means sharing its channel budget. Queue for a
        // slot rather than failing: before pooling, each command brought its
        // own connection and this ceiling did not exist.
        if (!isChannelExhausted(err)) throw err;
        if (opts.signal?.aborted) {
          throw new SshDiagError('EXEC_TIMEOUT', 'command aborted (client disconnected)');
        }
        if (Date.now() >= waitUntil) {
          throw new SshDiagError(
            'SSH_CONNECT_FAILED',
            `no free SSH channel on ${host.id} after ${waitBudgetMs}ms — too many commands running at once (sshd MaxSessions). Run fewer in parallel, or background the long ones.`,
          );
        }
        await sleep(CHANNEL_RETRY_MS);
      }
    }
  }

  /**
   * Open a long-lived exec channel on this host (stdin stays open).
   *
   * Used by the remote file-service daemon: one NDJSON RPC channel, killed when
   * the pool evicts the connection or the caller calls `handle.kill()`. Counts
   * as in-flight so the idle reaper will not drop the connection under it.
   *
   * `command` is a POSIX shell script (see `withPosixShell`); the wrap keeps
   * the daemon start (`VAR=val node …`) working on a non-POSIX account shell,
   * and stdin still reaches the daemon through it.
   */
  async execStream(
    host: HostEntry,
    command: string,
    opts: { secret?: string; timeoutMs?: number } = {},
  ): Promise<ExecStreamHandle> {
    const waitBudgetMs = Math.min(opts.timeoutMs ?? CHANNEL_WAIT_BUDGET_MS, CHANNEL_WAIT_BUDGET_MS);
    const waitUntil = Date.now() + waitBudgetMs;
    for (;;) {
      try {
        const entry = await this.acquire(host, opts.secret);
        const handle = await openExecStream(entry.client, withPosixShell(command));
        entry.execStreams.add(handle);
        entry.inFlight += 1;
        const release = (): void => {
          if (entry.execStreams.delete(handle)) {
            entry.inFlight -= 1;
            entry.lastUsed = this.opts.now();
          }
        };
        handle.onClose(release);
        handle.onError(release);
        return handle;
      } catch (err) {
        if (!isChannelExhausted(err)) throw err;
        if (Date.now() >= waitUntil) {
          throw new SshDiagError(
            'SSH_CONNECT_FAILED',
            `no free SSH channel on ${host.id} after ${waitBudgetMs}ms — too many commands running at once (sshd MaxSessions). Run fewer in parallel, or background the long ones.`,
          );
        }
        await sleep(CHANNEL_RETRY_MS);
      }
    }
  }

  /**
   * Convenience: run `fn` against the pooled connection's SFTP session.
   *
   * `timeoutMs` / `signal` bound the operation. ssh2 answers an SFTP request
   * only when the channel goes away, so an operation that outlives its budget
   * is cancelled by closing the SFTP session — a stuck request would otherwise
   * keep occupying the remote side long after its caller gave up. The SSH
   * connection itself survives: only the SFTP channel is torn down, and
   * `sftpFor` reopens one on the next call.
   *
   * The budget covers the whole call, retry included, so the caller can rely on
   * it staying under the node's unix-socket read deadline instead of racing it.
   */
  withSftp<T>(
    host: HostEntry,
    fn: (sftp: SFTPWrapper) => Promise<T>,
    secret?: string,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    const budgetMs = Math.max(1, Math.floor(opts.timeoutMs ?? DEFAULT_SFTP_OP_TIMEOUT_MS));
    if (opts.signal?.aborted) {
      return Promise.reject(
        new SshDiagError('EXEC_TIMEOUT', 'SFTP operation aborted (client disconnected)'),
      );
    }
    const message = `SFTP operation exceeded ${budgetMs}ms on ${host.id}`;
    let fired = false;
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    let expire: (err: Error) => void = () => {};
    const deadline = new Promise<never>((_resolve, reject) => {
      expire = reject;
    });
    let open: SFTPWrapper | null = null;
    const giveUp = (): void => {
      if (finished || fired) return;
      fired = true;
      try {
        open?.end();
      } catch {
        /* already gone */
      }
      expire(new SshDiagError('EXEC_TIMEOUT', message));
    };
    // Real clock, not the reaper's injectable `now`: the timer below is a real
    // one, and a frozen clock would make "has the budget elapsed?" never true.
    timer = setTimeout(giveUp, budgetMs);
    timer.unref?.();
    if (opts.signal) {
      onAbort = giveUp;
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    // Converting the abandoned operation's own failure into the budget error
    // keeps `withClient` from treating it as a lost connection: an EXEC_TIMEOUT
    // is neither `SSH_CONNECT_FAILED` nor a dead entry, so nothing re-runs `fn`
    // and no connection gets evicted on account of one slow SFTP call.
    const work = this.withClient(
      host,
      (_client: Client, entry: { sftp(): Promise<SFTPWrapper> }) =>
        entry.sftp().then(async (sftp: SFTPWrapper) => {
          if (fired) {
            try {
              sftp.end();
            } catch {
              /* already gone */
            }
            throw new SshDiagError('EXEC_TIMEOUT', message);
          }
          open = sftp;
          try {
            return await fn(sftp);
          } catch (err) {
            if (fired) throw new SshDiagError('EXEC_TIMEOUT', message);
            throw err;
          }
        }),
      secret,
    );
    return Promise.race([work, deadline]).finally(() => {
      finished = true;
      if (timer) clearTimeout(timer);
      if (onAbort) opts.signal?.removeEventListener('abort', onAbort);
    });
  }

  /** Drop one host's connection (e.g. after its credentials changed). */
  release(hostId: string): void {
    const entry = this.entries.get(hostId);
    if (entry) this.evict(hostId, entry);
  }

  /** Close every connection; the pool refuses further work afterwards. */
  closeAll(): void {
    this.closed = true;
    if (this.reaper) {
      clearInterval(this.reaper);
      this.reaper = null;
    }
    for (const [key, entry] of [...this.entries]) this.evict(key, entry);
  }
}
