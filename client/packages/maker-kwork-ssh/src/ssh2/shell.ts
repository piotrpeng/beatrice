/**
 * shell — an interactive pty on a remote host, for the terminal panel.
 *
 * The channel rides the pooled connection: SSH multiplexes channels, so a
 * terminal costs a channel rather than a whole new handshake, and a session
 * that already listed files opens its shell immediately.
 *
 * Lifetime is owned by whoever opened it. The daemon ties each shell to the
 * socket connection that requested it, so closing the terminal tab (which
 * closes the WebSocket, which closes that socket) tears the remote pty down —
 * no orphaned shells accumulating on the customer's machine.
 */

import type { ClientChannel } from 'ssh2';

import { SshDiagError, withPosixShell } from './connect.js';
import { shellQuote } from '../target.js';
import type { SshPool } from './pool.js';
import type { HostEntry } from '../hoststore.js';

export interface OpenShellOptions {
  cols?: number;
  rows?: number;
  /** Directory to start in; the shell `cd`s there before handing over. */
  cwd?: string;
  term?: string;
}

export interface RemoteShell {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
}

export interface ShellHandlers {
  onData(chunk: Buffer): void;
  onExit(code: number | null): void;
}

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

/**
 * Open a pty and stream it to `handlers`.
 *
 * Note the connection is held for the shell's whole life: `withClient` only
 * resolves once the shell ends, which is what keeps the pool from reaping the
 * connection under a terminal the user left open.
 */
export function openShell(
  pool: SshPool,
  host: HostEntry,
  opts: OpenShellOptions,
  handlers: ShellHandlers,
): Promise<RemoteShell> {
  const cols = Math.max(1, Math.floor(opts.cols ?? DEFAULT_COLS));
  const rows = Math.max(1, Math.floor(opts.rows ?? DEFAULT_ROWS));
  const term = opts.term || 'xterm-256color';

  return new Promise<RemoteShell>((resolveShell, rejectShell) => {
    let settled = false;
    void pool
      .withClient(host, (client) => {
        return new Promise<void>((done, fail) => {
          const onStream = (stream: ClientChannel) => {
            stream.on('data', (chunk: Buffer) => handlers.onData(chunk));
            // Remote stderr on a pty is usually already merged, but a server
            // may still deliver some separately; the terminal wants both.
            stream.stderr?.on('data', (chunk: Buffer) => handlers.onData(chunk));
            stream.on('close', (code: number | null) => {
              handlers.onExit(typeof code === 'number' ? code : null);
              done();
            });
            stream.on('error', () => {
              handlers.onExit(null);
              done();
            });

            if (!settled) {
              settled = true;
              resolveShell({
                write: (data: string) => {
                  stream.write(data);
                },
                resize: (nextCols: number, nextRows: number) => {
                  stream.setWindow(
                    Math.max(1, Math.floor(nextRows)),
                    Math.max(1, Math.floor(nextCols)),
                    0,
                    0,
                  );
                },
                close: () => {
                  try {
                    // end() only closes stdin. A remote `sleep` / top then
                    // keeps the pty and its process group. destroy() tears
                    // the channel down so sshd SIGHUPs the login shell.
                    const doomed = stream as ClientChannel & { destroy?: () => void };
                    if (typeof doomed.destroy === 'function') doomed.destroy();
                    else stream.end();
                  } catch {
                    // Already closed; the close handler has run or will.
                  }
                },
              });
            }
          };

          // `cd` rides the exec command line instead of being typed into the
          // pty, so the user's first screen isn't a stray echoed `cd /path`.
          // The shell is the account's own (`$SHELL`), started as a login
          // shell so the remote profile / rc runs and the prompt looks like
          // theirs. The whole thing runs under `sh -c`: on a tcsh account
          // sshd would otherwise parse the command itself and die with
          // `Bad : modifier in $ '-'`, so the terminal never opened.
          //
          // `-l` and nothing else. The pty already makes the shell
          // interactive, so `-i` would only restate it — and folded into `-il`
          // it becomes one argv token the csh family rejects outright
          // (`Unknown option: '-l'`), which is what killed a tcsh account's
          // terminal the moment it opened. `-l` on its own is a real login
          // shell for every shell apt to be someone's login shell, so the flag
          // needs no per-family branch.
          const login = `exec "\${SHELL:-/bin/bash}" -l`;
          const script = opts.cwd ? `cd ${shellQuote(opts.cwd)} 2>/dev/null; ${login}` : login;
          const command = withPosixShell(script);

          client.exec(command, { pty: { term, cols, rows } }, (execErr, execStream) => {
            if (!execErr) {
              onStream(execStream);
              return;
            }
            // Some sshd configs allow a shell request but not exec; that path
            // can't carry the cwd on the command line, so it types it in.
            client.shell({ term, cols, rows }, (err, stream: ClientChannel) => {
              if (err) {
                const diag = new SshDiagError('SSH_CONNECT_FAILED', String(err.message ?? err));
                if (!settled) {
                  settled = true;
                  rejectShell(diag);
                }
                fail(diag);
                return;
              }
              onStream(stream);
              if (opts.cwd) stream.write(`cd ${shellQuote(opts.cwd)}\n`);
            });
          });
        });
      })
      .catch((err) => {
        if (!settled) {
          settled = true;
          rejectShell(err);
        }
      });
  });
}
