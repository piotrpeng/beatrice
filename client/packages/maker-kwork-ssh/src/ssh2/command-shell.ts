/**
 * command-shell — one long-lived shell per host, so a command costs a write
 * instead of a channel.
 *
 * Why this exists: sshd charges real money for every exec channel. Measured
 * against a host 0.4ms away, `client.exec` takes ~128ms per command and 83ms
 * of that is just being granted the channel (PAM, fork, session setup). The
 * network is not the bottleneck — the session is. Writing the same command
 * into a shell that is already open costs ~14ms, a 9x difference that does not
 * depend on how far away the host is.
 *
 * The second win is state. Claude Code's native Bash tool keeps one shell
 * across calls, so `cd`, `export` and `source venv/bin/activate` mean what a
 * developer expects them to mean. A fresh exec channel per command throws all
 * of that away, which is why the old tool description had to teach `login=true`
 * workarounds for nvm and conda. The channel execs a login command explicitly
 * (see `open()` / `resolveLoginCommand()`) rather than requesting a bare
 * `shell`, so the profile is loaded once and every later command sees it.
 *
 * Why the interpreter is always bash, never the account's own login shell:
 * the framing below (`{ … }` grouping, `__kwork_rc=$?`,
 * `printf … >&2`) is bash syntax, so whatever reads our commands must be bash.
 * A bare `shell` channel runs whatever the account's login shell is configured
 * to be, and a csh-family account cannot parse any of it — the reply is a pile
 * of `Command not found` lines, our marker never lands, and the caller sees a
 * handshake timeout. That is a language mismatch, not a slow or broken host:
 * measured on a tcsh account, the same channel answers a tcsh-valid command in
 * milliseconds while the framing is still failing. So `<shell> -c "<login
 * command>"` runs the account's own shell exactly once, non-interactively, to
 * load its environment, and hands off to bash for the process that stays up.
 *
 * Framing: each command is followed by markers carrying a per-command random
 * id, written to stdout (with the exit code) and stderr. Waiting for both ends
 * removes the race between the two streams — output is complete when both
 * markers have landed, not when we guess the command is done.
 *
 * Interruption: without a pty there is no ^C to send, so a command that blows
 * its timeout takes the shell down with it and the next call opens a fresh one.
 * Losing shell state on timeout is the right trade — the alternative is
 * spawning a subshell per command, which would lose that state every time.
 */

import { StringDecoder } from 'node:string_decoder';

import type { Client, ClientChannel } from 'ssh2';

import { SshDiagError, type SshExecResult } from './connect.js';
import { shellQuote } from '../target.js';

/** Close a shell nobody has used for this long; the pool can then reap too. */
export const SHELL_IDLE_MS = 5 * 60_000;

/** Priming timeout when the caller gave none — kept only as a fallback. */
const DEFAULT_OPEN_TIMEOUT_MS = 20_000;

/** Bound on the one-off `echo $SHELL` probe — it must never outlast the open. */
const SHELL_PROBE_TIMEOUT_MS = 10_000;

const MAX_OUTPUT_BYTES = 512 * 1024;

/** Matches a shell path ending in `csh` or `tcsh` — the csh family. */
const CSH_FAMILY = /(?:^|\/)t?csh$/;

/**
 * csh/tcsh accounts only. Its whole job is to load the account's own
 * environment (`setenv PATH …`, license variables) before handing off to the
 * bash that will actually run our framing — see the module doc for why the
 * interpreter has to be bash.
 *
 * `-l` is not available for the loading step: tcsh refuses to combine `-l`
 * (source the login files) with `-c` (run one command, non-interactively),
 * and `-l` on its own goes interactive — which is not a shell we want holding
 * this channel. So this sources the exact files a real tcsh login would,
 * then hands off — under `-f` so tcsh's own automatic sourcing of
 * /etc/csh.cshrc and ~/.cshrc doesn't ALSO run and duplicate anything (a
 * plain, non-`-f` `-c` still auto-sources those two on its own, which is fine
 * — this list runs once, deliberately, instead of relying on that).
 *
 * These file names are not something a distro configures — they're
 * hardcoded in tcsh's own source, the same on every Linux/BSD/macOS build
 * of it, which is why it's safe to name them directly here.
 */
const TCSH_LOGIN_COMMAND =
  "tcsh -f -c '" +
  'source /etc/csh.cshrc >&/dev/null; ' +
  'source /etc/csh.login >&/dev/null; ' +
  'if (-e ~/.tcshrc) source ~/.tcshrc >&/dev/null; ' +
  'if (! -e ~/.tcshrc && -e ~/.cshrc) source ~/.cshrc >&/dev/null; ' +
  'if (-e ~/.login) source ~/.login >&/dev/null; ' +
  'exec bash --login' +
  "'";

function marker(): string {
  return `__kwork_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}__`;
}

/**
 * The largest `text.slice(0, i)` whose UTF-8 byte length is `<= maxBytes`,
 * walking whole code points (not UTF-16 code units) so the boundary never
 * lands inside a surrogate pair or a multi-byte character.
 */
function byteBoundary(text: string, maxBytes: number): number {
  let bytes = 0;
  let i = 0;
  while (i < text.length) {
    const codePoint = text.codePointAt(i) as number;
    const width = codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
    if (bytes + width > maxBytes) break;
    bytes += width;
    i += codePoint > 0xffff ? 2 : 1;
  }
  return i;
}

interface Pending {
  id: string;
  stdout: string;
  stderr: string;
  /**
   * Hold a multi-byte UTF-8 sequence that straddles two `data` chunks until
   * the rest of it arrives, instead of decoding each chunk on its own (which
   * would turn a split character into two U+FFFD). One per stream: a partial
   * sequence on stderr must never be completed by stdout's next byte.
   */
  stdoutDecoder: StringDecoder;
  stderrDecoder: StringDecoder;
  stdoutDone: boolean;
  stderrDone: boolean;
  exitCode: number | null;
  truncated: boolean;
  /** Priming swallows the login banner instead of returning it as output. */
  discard: boolean;
  /** Per-command stdout/stderr cap; a whole-tree walk needs more than the default. */
  maxOutputBytes: number;
  resolve(result: SshExecResult): void;
  reject(err: unknown): void;
  timer: ReturnType<typeof setTimeout> | null;
  /** Registered abort listener, removed on settle so it cannot fire later. */
  onAbort: (() => void) | null;
  /** The signal `onAbort` was registered on, needed to detach it. */
  signal?: AbortSignal;
}

export class CommandShell {
  private stream: ClientChannel | null = null;
  private opening: Promise<ClientChannel> | null = null;
  private pending: Pending | null = null;
  /** Directory this shell was last told to sit in, so `cd` is not re-sent. */
  private baseCwd: string | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  /** Set whenever opening (or re-opening) the shell itself failed. */
  private openFailed = false;

  /**
   * Which command starts the persistent shell — resolved once per
   * connection (the account's shell doesn't change mid-session) and reused
   * on every later reopen, so a timeout-triggered reopen doesn't re-probe.
   * Seeded from `loginShellHint` when the caller already knows the answer
   * (a host's `HostEntry.loginShell`, captured once at "test connection"
   * time) — dropped back to null if it ever turns out wrong, so the next
   * reopen re-probes live instead of repeating the same broken command.
   */
  private loginCommand: string | null = null;

  constructor(
    private readonly client: Client,
    loginShellHint?: string,
  ) {
    if (loginShellHint) {
      this.loginCommand = CSH_FAMILY.test(loginShellHint) ? TCSH_LOGIN_COMMAND : 'bash --login';
    }
  }

  /** True while a command is in flight; callers use another channel instead. */
  get busy(): boolean {
    return this.pending !== null;
  }

  /**
   * True once the handshake itself has failed — as opposed to a command that
   * merely ran long on an otherwise-healthy shell. The pool uses this to tell
   * "this one command timed out" (shell state resets, connection is fine)
   * apart from "this connection can no longer open a session channel at all"
   * (the whole connection is worth replacing, not just the shell).
   */
  get brokenOpen(): boolean {
    return this.openFailed;
  }

  /**
   * `echo $SHELL` on a plain exec channel — same shape as the instant `true`
   * probe `ssh_host_status` runs, so it inherits that probe's timing. Falls
   * back to the bash-family command on any failure (no output, timeout,
   * channel error): that command was always correct before this file knew
   * about tcsh, so an inconclusive probe should not make things worse.
   */
  private probeShellPath(timeoutMs: number): Promise<string> {
    return new Promise<string>((resolvePath) => {
      let out = '';
      let settled = false;
      const finish = (value: string): void => {
        if (settled) return;
        settled = true;
        resolvePath(value);
      };
      this.client.exec('echo "$SHELL"', { pty: false }, (err, stream) => {
        if (err || !stream) {
          finish('');
          return;
        }
        const timer = setTimeout(() => {
          try {
            (stream as ClientChannel & { destroy?: () => void }).destroy?.();
          } catch {
            /* already gone */
          }
          finish('');
        }, timeoutMs);
        timer.unref?.();
        stream.on('data', (d: Buffer) => {
          out += d.toString('utf8');
        });
        stream.on('close', () => {
          clearTimeout(timer);
          finish(out.trim());
        });
        stream.on('error', () => {
          clearTimeout(timer);
          finish('');
        });
      });
    });
  }

  /** Resolved once per connection; see the `loginCommand` field doc. */
  private async resolveLoginCommand(timeoutMs: number): Promise<string> {
    if (this.loginCommand) return this.loginCommand;
    const shellPath = await this.probeShellPath(timeoutMs);
    this.loginCommand = CSH_FAMILY.test(shellPath) ? TCSH_LOGIN_COMMAND : 'bash --login';
    return this.loginCommand;
  }

  private open(timeoutMs?: number): Promise<ClientChannel> {
    if (this.stream) return Promise.resolve(this.stream);
    if (this.opening) return this.opening;
    const effectiveTimeout = timeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
    this.opening = this.resolveLoginCommand(Math.min(effectiveTimeout, SHELL_PROBE_TIMEOUT_MS))
      .then(
        (loginCommand) =>
          new Promise<ClientChannel>((resolve, reject) => {
            // Exec the login command instead of requesting a bare `shell`
            // channel, so the process that reads our commands is bash rather
            // than whatever the account's login shell happens to be. This is
            // about the language our framing is written in, not about the
            // account's shell being slow or broken: send `{ … }` and
            // `__kwork_rc=$?` to a tcsh channel and it answers with
            // `Command not found` lines, our marker never lands, and the
            // caller reads that as a handshake timeout. Naming the interpreter
            // sidesteps the mismatch entirely — the account's own shell still
            // runs, but only once and non-interactively, as
            // `<shell> -c "<loginCommand>"`, to load its environment before
            // bash takes over.
            //
            // `pty: false` is on purpose: a pty echoes every command back and
            // wraps output in prompts and control sequences we would have to
            // strip.
            this.client.exec(loginCommand, { pty: false }, (err, stream) => {
              if (err) {
                this.openFailed = true;
                reject(new SshDiagError('SSH_CONNECT_FAILED', String(err?.message ?? err)));
                return;
              }
              stream.on('data', (d: Buffer) => this.absorb(d, 'stdout'));
              stream.stderr.on('data', (d: Buffer) => this.absorb(d, 'stderr'));
              const dropped = (): void => {
                this.stream = null;
                this.baseCwd = null;
                // Usually self-inflicted: `exit` in a command ends this shell rather
                // than a subshell, because the command runs here so that `cd` and
                // `export` persist. Say so — a bare "connection failed" would send
                // the caller looking for a network problem that isn't there.
                this.failPending(
                  new SshDiagError(
                    'INTERNAL',
                    'the remote shell exited before the command finished (a bare `exit` in the command will do this — run it in a subshell as `( … )` instead). A fresh shell opens on the next call; its working directory and exported variables are gone.',
                  ),
                );
              };
              stream.on('close', dropped);
              stream.on('error', dropped);
              this.stream = stream;
              // The login command runs the profile and prints its MOTD /
              // banner before we ask for anything. Burn it here, or it
              // would be handed back as the first command's stdout. Bounded by the
              // caller's own timeout, not a fixed guess: a slow-loading rc (module
              // loads, a heavy profile script) is a real scenario, not just a hung
              // connection, and the caller is who knows how long that host needs.
              this.dispatch(stream, ':', {
                discard: true,
                timeoutMs: effectiveTimeout,
              }).then(
                () => {
                  this.openFailed = false;
                  resolve(stream);
                },
                (e: unknown) => {
                  this.openFailed = true;
                  reject(e);
                },
              );
            });
          }),
      )
      .finally(() => {
        this.opening = null;
      });
    return this.opening;
  }

  /**
   * Run one command. `cwd` is the directory the caller wants as a starting
   * point: it is only sent when it changes, so a `cd` the command itself does
   * survives into the next call, exactly like a real terminal. `forceCwd`
   * marks a directory the caller asked for explicitly: that one is always
   * entered, because the shell may have left it via an earlier command's `cd`.
   */
  async run(
    command: string,
    opts: {
      cwd?: string;
      forceCwd?: boolean;
      input?: string;
      timeoutMs?: number;
      /** Cap on stdout/stderr for this command; defaults to 512KB. */
      maxOutputBytes?: number;
      /**
       * Cancellation from the requester. Without a pty there is no ^C, so this
       * drops the shell exactly like a timeout does; the next call reopens one.
       */
      signal?: AbortSignal;
    } = {},
  ): Promise<SshExecResult & { freshShell: boolean }> {
    if (this.closed) throw new SshDiagError('SSH_CONNECT_FAILED', 'shell is closed');
    if (this.pending) {
      throw new SshDiagError('INTERNAL', 'shell is busy; the pool serializes calls');
    }
    // No live stream means this command lands in a newly started shell, with
    // none of the `cd` / `export` state an earlier one may have built up.
    const freshShell = this.stream === null;
    const stream = await this.open(opts.timeoutMs);
    return { ...(await this.dispatch(stream, command, opts)), freshShell };
  }

  private dispatch(
    stream: ClientChannel,
    command: string,
    opts: {
      cwd?: string;
      forceCwd?: boolean;
      input?: string;
      timeoutMs?: number;
      discard?: boolean;
      maxOutputBytes?: number;
      signal?: AbortSignal;
    },
  ): Promise<SshExecResult> {
    const id = marker();
    return new Promise<SshExecResult>((resolve, reject) => {
      const pending: Pending = {
        id,
        stdout: '',
        stderr: '',
        stdoutDecoder: new StringDecoder('utf8'),
        stderrDecoder: new StringDecoder('utf8'),
        stdoutDone: false,
        stderrDone: false,
        exitCode: null,
        truncated: false,
        discard: opts.discard === true,
        maxOutputBytes: opts.maxOutputBytes ?? MAX_OUTPUT_BYTES,
        resolve,
        reject,
        timer: null,
        onAbort: null,
        signal: opts.signal,
      };
      this.pending = pending;

      if (opts.timeoutMs && opts.timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          // No pty means no ^C. Tear the shell down; the next call reopens it.
          this.dropShell();
          if (opts.discard) {
            // The login command didn't even let the shell finish starting.
            // If it came from a persisted hint that's now stale (the
            // account's shell changed since the host was last tested),
            // trusting it forever would just repeat this timeout on every
            // reopen. Drop it so the next open() probes live instead.
            this.loginCommand = null;
          }
          this.failPending(
            opts.discard
              ? new SshDiagError(
                  'SSH_HANDSHAKE_TIMEOUT',
                  `remote login shell did not finish starting within ${opts.timeoutMs}ms (profile/rc still running) — this is a handshake timeout, no command of yours ran yet`,
                )
              : new SshDiagError(
                  'EXEC_TIMEOUT',
                  `command exceeded ${opts.timeoutMs}ms on the remote host (the shell was reset, so its working directory and exported variables are gone)`,
                ),
          );
        }, opts.timeoutMs);
        pending.timer.unref?.();
      }

      // Cancellation reuses the timeout teardown: no pty means no ^C, so drop
      // the shell and reject. Internal callers treat that as "lose this shell",
      // which is free — the next command reopens one.
      if (opts.signal) {
        if (opts.signal.aborted) {
          this.failPending(new SshDiagError('EXEC_TIMEOUT', 'command aborted (client disconnected)'));
          return;
        }
        const onAbort = (): void => {
          this.dropShell();
          this.failPending(new SshDiagError('EXEC_TIMEOUT', 'command aborted (client disconnected)'));
        };
        pending.onAbort = onAbort;
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }

      const lines: string[] = [];
      if (opts.cwd && (opts.forceCwd || opts.cwd !== this.baseCwd)) {
        lines.push(`cd ${shellQuote(opts.cwd)}`);
        this.baseCwd = opts.cwd;
      }
      // `{ …\n}` groups without a subshell, so `cd` and `export` inside the
      // command still land in THIS shell. The redirect stops a command that
      // reads stdin from swallowing the marker lines queued behind it: a
      // heredoc when the caller supplied input, /dev/null otherwise.
      lines.push('{');
      lines.push(command);
      if (opts.input === undefined) {
        lines.push('} < /dev/null');
      } else {
        const eof = `${id}_stdin`;
        lines.push(`} <<'${eof}'`);
        lines.push(opts.input.endsWith('\n') ? opts.input.slice(0, -1) : opts.input);
        lines.push(eof);
      }
      lines.push('__kwork_rc=$?');
      lines.push(`printf '\\n%s%s\\n' ${shellQuote(id)} "$__kwork_rc"`);
      lines.push(`printf '\\n%s\\n' ${shellQuote(id)} >&2`);
      stream.write(`${lines.join('\n')}\n`);
    });
  }

  private absorb(chunk: Buffer, which: 'stdout' | 'stderr'): void {
    const pending = this.pending;
    if (!pending) return;

    if (which === 'stdout') {
      pending.stdout += pending.stdoutDecoder.write(chunk);
      // Exit code rides the stdout marker.
      const hit = new RegExp(`\\n?${pending.id}(-?\\d+)\\n`).exec(pending.stdout);
      if (hit) {
        pending.exitCode = Number(hit[1]);
        pending.stdout = pending.stdout.slice(0, hit.index);
        pending.stdoutDone = true;
      }
    } else {
      pending.stderr += pending.stderrDecoder.write(chunk);
      const hit = new RegExp(`\\n?${pending.id}\\n`).exec(pending.stderr);
      if (hit) {
        pending.stderr = pending.stderr.slice(0, hit.index);
        pending.stderrDone = true;
      }
    }

    pending.stdout = this.capOutput(pending, pending.stdout, pending.stdoutDone);
    pending.stderr = this.capOutput(pending, pending.stderr, pending.stderrDone);

    if (pending.stdoutDone && pending.stderrDone) this.settle(pending);
  }

  /**
   * Trim output past the budget, keeping the first half and the latest half:
   * the end of a command's output is usually where its error is.
   * `maxOutputBytes` is a byte count, not a character count — a JS string's
   * `.length` is UTF-16 code units, which for CJK text is roughly a third of
   * its UTF-8 byte size — so both cuts are computed in bytes and land between
   * code points. Re-applying this on every chunk keeps the head stable and
   * slides the tail forward. Until the marker has landed the tail keeps one
   * marker-length of slack: the marker can straddle two `data` chunks, and
   * output that fills the budget exactly is not truncated.
   */
  private capOutput(pending: Pending, text: string, done: boolean): string {
    const slack = done ? 0 : pending.id.length + 16;
    const max = pending.maxOutputBytes;
    const totalBytes = Buffer.byteLength(text, 'utf8');
    if (totalBytes <= max + slack) return text;
    pending.truncated = true;
    const half = Math.floor(max / 2);
    const drop = totalBytes - (max - half + slack);
    // First index whose suffix fits in the tail budget.
    let tailStart = byteBoundary(text, drop);
    if (Buffer.byteLength(text.slice(0, tailStart), 'utf8') < drop) {
      tailStart += (text.codePointAt(tailStart) as number) > 0xffff ? 2 : 1;
    }
    return text.slice(0, byteBoundary(text, half)) + text.slice(tailStart);
  }

  private settle(pending: Pending): void {
    if (pending.timer) clearTimeout(pending.timer);
    this.detachAbort(pending);
    this.pending = null;
    this.armIdle();
    // Release the bytes a decoder was still holding. Output that ends inside a
    // multi-byte character would otherwise lose its last one or two bytes.
    pending.stdout += pending.stdoutDecoder.end();
    pending.stderr += pending.stderrDecoder.end();
    pending.resolve({
      stdout: pending.discard ? '' : pending.stdout,
      stderr: pending.discard ? '' : pending.stderr,
      exitCode: pending.exitCode,
      truncated: pending.discard ? false : pending.truncated,
    });
  }

  private failPending(err: unknown): void {
    const pending = this.pending;
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    this.detachAbort(pending);
    this.pending = null;
    pending.reject(err);
  }

  /** Drop a registered abort listener so it cannot fire after the command settled. */
  private detachAbort(pending: Pending): void {
    const onAbort = pending.onAbort;
    if (!onAbort || !pending.signal) return;
    pending.signal.removeEventListener('abort', onAbort);
    pending.onAbort = null;
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.dropShell(), SHELL_IDLE_MS);
    this.idleTimer.unref?.();
  }

  private dropShell(): void {
    const stream = this.stream;
    this.stream = null;
    this.baseCwd = null;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (!stream) return;
    try {
      // end() only closes stdin, which leaves a blocked command holding the
      // channel; destroy() makes sshd hang up on the shell's process group.
      const doomed = stream as ClientChannel & { destroy?: () => void };
      if (typeof doomed.destroy === 'function') doomed.destroy();
      else stream.end();
    } catch {
      // Already gone.
    }
  }

  close(): void {
    this.closed = true;
    this.dropShell();
    this.failPending(new SshDiagError('SSH_CONNECT_FAILED', 'shell is closed'));
  }
}
