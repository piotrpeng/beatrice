/**
 * connect — one-shot ssh2 connection for the current operator's host entry.
 *
 * Auth is key-based or password (both read from $HOME/.ssh/keys/<id>); no
 * agent forwarding, no bare system `ssh` exec.
 *
 * Two lifetimes live here: `execOnRemote` opens and closes a connection per
 * call, while `openClient` + `runExec` / `sftpGet` / `sftpPut` let the pool
 * (`pool.ts`) keep a connection alive across many operations. Only genuine
 * one-shots — a connectivity probe, a "can we reach this host at all" check —
 * belong on the one-shot path: everything a session issues repeatedly must go
 * through the pool, or every call pays a TCP handshake plus a key exchange.
 */

import crypto, { createHash } from 'node:crypto';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { Client } from 'ssh2';

import type { HostEntry } from '../hoststore.js';
import { readSecret, readKnownHosts, writeKnownHost } from '../hoststore.js';
import { shellQuote } from '../target.js';

/**
 * Run a command through a POSIX shell, whatever the account's login shell is.
 *
 * A bare `client.exec` / `execStream` hands the string to sshd, which runs it
 * as the account's own login shell (`$SHELL -c "<command>"`) — not `sh`. On a
 * tcsh/csh/fish account that shell is not POSIX, so an ordinary script like
 * `cd X 2>/dev/null || exit 66; { find …; }` is parsed by tcsh and dies on its
 * first bashism (`Too many arguments`, `Ambiguous output redirect`,
 * `{ : Command not found`), silently — the channel still exits cleanly. The
 * same breaks `VAR=val cmd` (`KWORK_FS_PIDFILE=… node …`) and `${VAR:-x}`.
 *
 * Wrapping the script in `sh -c '<script>'` leaves the account's shell only
 * that one invocation to parse and runs the script under a POSIX shell on
 * every host. `pool.run` needs no wrap: command-shell.ts opens its shell with
 * an explicit `bash --login`. SFTP ops never touch a shell at all.
 */
export function withPosixShell(command: string): string {
  return `sh -c ${shellQuote(command)}`;
}

export type SshDiagErrorCode =
  | 'SSH_AUTH_FAILED'
  | 'SSH_CONNECT_FAILED'
  | 'SSH_SECRET_NOT_FOUND'
  | 'EXEC_TIMEOUT'
  | 'SSH_HANDSHAKE_TIMEOUT'
  | 'HOST_KEY_UNVERIFIED'
  | 'INTERNAL';

export class SshDiagError extends Error {
  readonly code: SshDiagErrorCode;
  constructor(code: SshDiagErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SshDiagError';
    this.code = code;
  }
}

export interface SshExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  /** true when the output byte cap was hit and the stream was truncated. */
  truncated: boolean;
}

export interface ConnectOptions {
  host: HostEntry;
  home: string;
  /** Inline secret for unsaved probe; when omitted, read from keys/<id>. */
  secret?: string;
  /** Project connections use a fingerprint pinned on the project resource. */
  verifyHost?: (key: Buffer) => boolean;
  /** Connection timeout ms (default 20s). */
  connectTimeoutMs?: number;
  /** Per-stream output byte cap; default 512KB. */
  maxOutputBytes?: number;
  /**
   * Keepalive cadence override, in ms. Production callers leave this unset and
   * get `KEEPALIVE_INTERVAL_MS`; tests pass a short value so the real
   * `openClient` path can be exercised without waiting 45s for a drop.
   */
  keepaliveIntervalMs?: number;
  keepaliveCountMax?: number;
}

/**
 * Keepalive cadence for pooled connections. Without these a silently dropped
 * path (NAT timeout, dead middlebox) leaves the client believing the session
 * is alive until the next command writes into the void. ssh2 sends a
 * keepalive@openssh.com request every interval and closes the client after
 * `countMax` unanswered ones, which surfaces the drop as a normal reconnect.
 */
export const KEEPALIVE_INTERVAL_MS = 15_000;
export const KEEPALIVE_COUNT_MAX = 3;

/** sha256 fingerprint of the SSH host key, matching ssh2's hostVerifier input. */
export function hostKeyFingerprint(key: Buffer): string {
  return createHash('sha256').update(key).digest('base64');
}

/**
 * Resolve the remote host key (TOFU): accept + persist an unknown key, and
 * reject a changed key. Identity is `host:port`, like the desktop
 * FileHostKeyStore, so two sshd behind one IP on different ports keep separate
 * pins. Port 22 also reads and writes the bare `host` key older builds used;
 * no other port falls back to it.
 */
export function makeHostVerifier(home: string, host: string, port: number) {
  const id = `${host}:${port}`;
  return (key: Buffer): boolean => {
    const fp = hostKeyFingerprint(key);
    const known = readKnownHosts(home);
    const existing = known[id] ?? (port === 22 ? known[host] : undefined);
    if (existing !== undefined && existing !== fp) {
      throw new SshDiagError(
        'HOST_KEY_UNVERIFIED',
        `host key for ${id} changed; refusing to connect (potential MITM)`,
      );
    }
    writeKnownHost(home, id, fp);
    if (port === 22) writeKnownHost(home, host, fp);
    return true;
  };
}

/**
 * Open an ssh2 Client with this host's auth; resolves once authenticated.
 * The caller owns close (client.end()).
 */
export function openClient(
  opts: ConnectOptions,
): Promise<Client> {
  const { host, home } = opts;
  const secret = opts.secret?.trim() ? opts.secret : readSecret(host, home);
  if (secret === null || !secret.trim()) {
    return Promise.reject(
      new SshDiagError(
        'SSH_SECRET_NOT_FOUND',
        `secret for host "${host.id}" (${host.auth}) not found at $HOME/.ssh/keys/${host.id}`,
      ),
    );
  }
  const client = new Client();
  const connectTimeoutMs = opts.connectTimeoutMs ?? 20_000;
  const authConfig =
    host.auth === 'password'
      ? { password: secret }
      : { privateKey: secret };
  const verifyHost = opts.verifyHost ?? makeHostVerifier(home, host.host, host.port || 22);
  let verificationError: unknown;
  return new Promise<Client>((resolve, reject) => {
    client
      .on('ready', () => resolve(client))
      .on('error', (err: Error) => {
        const msg = String(err?.message ?? err);
        if (verificationError !== undefined) {
          reject(verificationError);
        } else if (/all configured authentication methods failed|Publickey/i.test(msg)) {
          reject(new SshDiagError('SSH_AUTH_FAILED', msg));
        } else {
          reject(new SshDiagError('SSH_CONNECT_FAILED', msg));
        }
      })
      .connect({
        host: host.host,
        port: host.port || 22,
        username: host.user,
        ...authConfig,
        readyTimeout: connectTimeoutMs,
        keepaliveInterval: opts.keepaliveIntervalMs ?? KEEPALIVE_INTERVAL_MS,
        keepaliveCountMax: opts.keepaliveCountMax ?? KEEPALIVE_COUNT_MAX,
        hostVerifier: (key: Buffer) => {
          try {
            return verifyHost(key);
          } catch (error) {
            // ssh2 runs the verifier during the handshake. Return a rejection
            // to the protocol and report the original diagnostic to the caller.
            verificationError = error;
            return false;
          }
        },
      });
  });
}

/**
 * A long-lived SSH exec channel. Unlike `runExec`, stdin stays open until
 * `kill()` — the remote file-service daemon reads NDJSON from it and exits on
 * EOF. Bytes on stdout are delivered raw so a multi-byte UTF-8 sequence split
 * across TCP chunks is not turned into U+FFFD before the NDJSON decoder sees it.
 */
export interface ExecStreamHandle {
  write(data: string | Buffer): void;
  onStdout(cb: (chunk: string) => void): () => void;
  onStdoutBytes(cb: (chunk: Buffer) => void): () => void;
  onStderr(cb: (chunk: string) => void): () => void;
  onClose(cb: (info: { code: number | null; signal: string | null }) => void): () => void;
  onError(cb: (err: Error) => void): () => void;
  kill(signal?: string): void;
}

function wrapExecStream(stream: {
  write(data: string | Buffer): boolean;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  stderr: { on(event: string, listener: (...args: unknown[]) => void): unknown };
  signal?(name: string): void;
  close?(): void;
  destroy?(): void;
}): ExecStreamHandle {
  const stdoutListeners = new Set<(chunk: string) => void>();
  const stdoutByteListeners = new Set<(chunk: Buffer) => void>();
  const stderrListeners = new Set<(chunk: string) => void>();
  const closeListeners = new Set<(info: { code: number | null; signal: string | null }) => void>();
  const errorListeners = new Set<(err: Error) => void>();
  let closed = false;

  stream.on('data', (d: unknown) => {
    const buf = Buffer.isBuffer(d) ? d : Buffer.from(String(d));
    for (const cb of stdoutByteListeners) cb(buf);
    if (stdoutListeners.size > 0) {
      const text = buf.toString('utf8');
      for (const cb of stdoutListeners) cb(text);
    }
  });
  stream.stderr.on('data', (d: unknown) => {
    const text = Buffer.isBuffer(d) ? d.toString('utf8') : String(d);
    for (const cb of stderrListeners) cb(text);
  });
  stream.on('close', (code: unknown, signal: unknown) => {
    if (closed) return;
    closed = true;
    const info = {
      code: typeof code === 'number' ? code : null,
      signal: typeof signal === 'string' ? signal : null,
    };
    for (const cb of closeListeners) cb(info);
  });
  stream.on('error', (e: unknown) => {
    const err = e instanceof Error ? e : new Error(String(e));
    for (const cb of errorListeners) cb(err);
  });

  const unsubscribe = <T>(set: Set<T>, cb: T): (() => void) => {
    set.add(cb);
    return () => {
      set.delete(cb);
    };
  };

  return {
    write(data) {
      if (closed) return;
      stream.write(data);
    },
    onStdout: (cb) => unsubscribe(stdoutListeners, cb),
    onStdoutBytes: (cb) => unsubscribe(stdoutByteListeners, cb),
    onStderr: (cb) => unsubscribe(stderrListeners, cb),
    onClose: (cb) => unsubscribe(closeListeners, cb),
    onError: (cb) => unsubscribe(errorListeners, cb),
    kill(signal = 'KILL') {
      if (closed) return;
      try {
        stream.signal?.(signal);
      } catch {
        /* OpenSSH ignores the SSH signal request */
      }
      try {
        stream.close?.();
      } catch {
        /* channel already gone */
      }
      try {
        stream.destroy?.();
      } catch {
        /* already destroyed */
      }
    },
  };
}

/** Open a long-lived exec channel; the caller owns stdin and must `kill()` it. */
export function openExecStream(client: Client, command: string): Promise<ExecStreamHandle> {
  return new Promise<ExecStreamHandle>((resolve, reject) => {
    client.exec(command, { pty: false }, (err, stream) => {
      if (err || !stream) {
        reject(new SshDiagError('SSH_CONNECT_FAILED', String(err?.message ?? err ?? 'no stream')));
        return;
      }
      resolve(wrapExecStream(stream));
    });
  });
}

/**
 * Run one command on an already-open client. Does NOT close the client —
 * the caller owns its lifetime (one-shot callers close, the pool reuses).
 *
 * `timeoutMs` bounds the command itself, not just the connect: without it a
 * remote process that never exits leaves the caller waiting forever, which the
 * user experiences as a hung session rather than a timeout.
 *
 * `signal` cancels the command because its requester went away (the daemon
 * socket closed). It reuses `EXEC_TIMEOUT` rather than inventing a code: from
 * the caller's point of view the command was cut short, same as a budget hit.
 */
export function runExec(
  client: Client,
  command: string,
  opts: {
    input?: string | Buffer;
    maxOutputBytes?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<SshExecResult> {
  const { input, timeoutMs, signal } = opts;
  const maxOutputBytes = opts.maxOutputBytes ?? 512 * 1024;

  return new Promise<SshExecResult>((resolve, reject) => {
    // An already-aborted signal means the caller is gone: there is nothing to
    // run and no channel worth opening.
    if (signal?.aborted) {
      reject(new SshDiagError('EXEC_TIMEOUT', 'command aborted (client disconnected)'));
      return;
    }
    client.exec(command, { pty: false }, (err, stream) => {
      if (err) {
        reject(new SshDiagError('SSH_CONNECT_FAILED', String(err?.message ?? err)));
        return;
      }
      let stdout = '';
      let stderr = '';
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let stdoutTruncated = false;
      let stderrTruncated = false;
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let onAbort: (() => void) | null = null;

      /** Run the first outcome that arrives and ignore the rest. */
      const settle = (emit: () => void): void => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        if (onAbort && signal) signal.removeEventListener('abort', onAbort);
        emit();
      };

      // `bytes` tracks the actual UTF-8 byte count fed to the decoder so far
      // — `acc.length` is UTF-16 code units, which for CJK output is roughly
      // a third of the byte size `maxOutputBytes` is meant to bound. Once
      // truncated flips true it stays true: a later chunk must never un-set
      // it just because the decoded string happens to still read short.
      const append = (
        buf: Buffer,
        acc: string,
        bytes: number,
        truncated: boolean,
        decoder: StringDecoder,
      ): [string, number, boolean] => {
        if (truncated || bytes >= maxOutputBytes) return [acc, bytes, true];
        const take = buf.subarray(0, Math.min(maxOutputBytes - bytes, buf.length));
        return [acc + decoder.write(take), bytes + take.length, take.length < buf.length];
      };

      // One decoder per stream, holding a multi-byte UTF-8 sequence that
      // straddles two `data` chunks until the rest of it arrives — decoding
      // each chunk on its own would turn a split character into U+FFFD. This
      // is the channel `runInternal` falls back to whenever its persistent
      // shell is busy, so `grep` / `tree` output lands here under load.
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');

      stream.on('data', (d: Buffer) => {
        [stdout, stdoutBytes, stdoutTruncated] = append(d, stdout, stdoutBytes, stdoutTruncated, stdoutDecoder);
      });
      stream.stderr.on('data', (d: Buffer) => {
        [stderr, stderrBytes, stderrTruncated] = append(d, stderr, stderrBytes, stderrTruncated, stderrDecoder);
      });
      stream.on('close', (code: number | null) => {
        settle(() => {
          // Release the bytes a decoder still holds, or output ending inside a
          // multi-byte character loses its last one or two bytes.
          stdout += stdoutDecoder.end();
          stderr += stderrDecoder.end();
          resolve({
            stdout,
            stderr,
            exitCode: code,
            truncated: stdoutTruncated || stderrTruncated,
          });
        });
      });
      stream.on('error', (e: Error) => {
        settle(() => reject(new SshDiagError('SSH_CONNECT_FAILED', String(e?.message ?? e))));
      });

      // The requester went away (daemon socket closed): close the channel the
      // same best-effort way the timeout branch does, so the remote is not
      // left holding a session nobody will ever read.
      onAbort = () =>
        settle(() => {
          try {
            stream.signal('KILL');
          } catch { /* not supported by this server */ }
          try {
            stream.close();
          } catch { /* channel already gone */ }
          reject(new SshDiagError('EXEC_TIMEOUT', 'command aborted (client disconnected)'));
        });
      if (signal) {
        // Adding the listener is too late for an abort that already happened.
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }

      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          settle(() => {
            // Best effort only: OpenSSH does not implement the SSH "signal"
            // request, so closing the channel is what actually frees our side.
            // A detached remote process can outlive this — the tool description
            // tells Claude to background long jobs and poll instead.
            try {
              stream.signal('KILL');
            } catch { /* not supported by this server */ }
            try {
              stream.close();
            } catch { /* channel already gone */ }
            reject(
              new SshDiagError('EXEC_TIMEOUT', `command exceeded ${timeoutMs}ms on the remote host`),
            );
          });
        }, timeoutMs);
        timer.unref?.();
      }

      if (done) return;
      if (input !== undefined && input !== null && input !== '') stream.write(input);
      stream.end();
    });
  });
}

/** Open an ssh2 Client and run one command; always closes the connection. */
export async function execOnRemote(
  opts: ConnectOptions & { command: string; input?: string; label?: string; signal?: AbortSignal },
): Promise<SshExecResult> {
  const client = await openClient(opts);
  try {
    return await runExec(client, opts.command, {
      input: opts.input,
      maxOutputBytes: opts.maxOutputBytes,
      signal: opts.signal,
    });
  } finally {
    client.end();
  }
}

/**
 * Classify an SFTP failure. ssh2 sets a numeric SFTP status (2 = no such file,
 * 3 = permission denied, …) when the server answered — the session is healthy
 * and the caller just asked for something that is not there. Only errors
 * without one (channel closed, "No response from server", socket errors) mean
 * the connection is gone; the pool evicts and reconnects on those alone.
 */
export function sftpErrorDiag(err: unknown): SshDiagError {
  const msg = err instanceof Error ? err.message : String(err);
  const status = (err as { code?: unknown } | null)?.code;
  return new SshDiagError(typeof status === 'number' ? 'INTERNAL' : 'SSH_CONNECT_FAILED', msg, { cause: err });
}

/**
 * SFTP primitives against an already-open session (the pool owns it).
 *
 * `fastGet` / `fastPut` open their own parallel read/write handles over that
 * one SFTP channel, so transfers still stream in chunks without needing a
 * connection of their own.
 */

/** Download a remote file to a local path (streamed, binary-safe). */
export function sftpGet(
  sftp: import('ssh2').SFTPWrapper,
  remotePath: string,
  localPath: string,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    sftp.fastGet(remotePath, localPath, (err) =>
      err ? reject(sftpErrorDiag(err)) : resolve(),
    );
  });
}

/** Upload a local file to a remote path (streamed, binary-safe). */
export function sftpPut(
  sftp: import('ssh2').SFTPWrapper,
  localPath: string,
  remotePath: string,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    sftp.fastPut(localPath, remotePath, (err) =>
      err ? reject(sftpErrorDiag(err)) : resolve(),
    );
  });
}

/** Stat a remote path, or null when nothing is there. */
export function sftpStatOrNull(
  sftp: import('ssh2').SFTPWrapper,
  remotePath: string,
): Promise<import('ssh2').Stats | null> {
  return new Promise((resolve, reject) => {
    sftp.stat(remotePath, (err, st) => {
      if (!err) return resolve(st);
      // SSH_FX_NO_SUCH_FILE
      if ((err as { code?: unknown }).code === 2) return resolve(null);
      reject(sftpErrorDiag(err));
    });
  });
}

/**
 * Upload to a same-directory temp file, then rename it over `remotePath`, so
 * a transfer cut off halfway never leaves a truncated target behind. An
 * existing target keeps its permission bits.
 */
export async function sftpPutAtomic(
  sftp: import('ssh2').SFTPWrapper,
  localPath: string,
  remotePath: string,
  existingMode: number | null,
): Promise<void> {
  const tmp = path.posix.join(
    path.posix.dirname(remotePath),
    `.${path.posix.basename(remotePath)}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const call = (fn: (cb: (err?: Error | null) => void) => void) =>
    new Promise<void>((resolve, reject) => fn((err) => (err ? reject(sftpErrorDiag(err)) : resolve())));
  try {
    await sftpPut(sftp, localPath, tmp);
    if (existingMode !== null) await call((cb) => sftp.chmod(tmp, existingMode & 0o7777, cb));
    try {
      await call((cb) => sftp.ext_openssh_rename(tmp, remotePath, cb));
    } catch (err) {
      if (!(err instanceof Error && /does not support/.test(err.message))) throw err;
      // Plain SFTP rename refuses an existing target; without the OpenSSH
      // extension the old file has to go first (a short non-atomic window).
      if (existingMode !== null) await call((cb) => sftp.unlink(remotePath, cb));
      await call((cb) => sftp.rename(tmp, remotePath, cb));
    }
  } catch (err) {
    // ponytail: if the pool timeout already closed the SFTP session this
    // cleanup cannot reach the host and the dot-temp file stays behind.
    sftp.unlink(tmp, () => {});
    throw err;
  }
}

/** Stat a path **on the remote host**. */
export function sftpStat(
  sftp: import('ssh2').SFTPWrapper,
  remotePath: string,
): Promise<import('ssh2').Stats> {
  return new Promise<import('ssh2').Stats>((resolve, reject) => {
    sftp.stat(remotePath, (err, st) => (err ? reject(sftpErrorDiag(err)) : resolve(st)));
  });
}
