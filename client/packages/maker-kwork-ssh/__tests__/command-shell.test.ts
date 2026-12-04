/**
 * The framing contract of the long-lived shell: what comes back must be the
 * command's own output, never the login banner, never the marker lines, and
 * never the previous command's tail.
 */

import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';

import type { Client } from 'ssh2';

import { CommandShell } from '../src/ssh2/command-shell.js';

/** Marker the shell appends: `\n<id><rc>\n` on stdout, `\n<id>\n` on stderr. */
const MARKER = /__kwork_[a-z0-9]+__/;

/**
 * A fake remote shell: collects what we write, and answers each command with
 * scripted output followed by the markers a real shell would print.
 */
class FakeShellStream extends EventEmitter {
  readonly stderr = new EventEmitter();
  readonly writes: string[] = [];
  destroyed = false;
  /** Answer for each command in order. `kill` = the shell dies instead. */
  script: Array<{
    stdout?: string;
    stderr?: string;
    rc?: number;
    kill?: boolean;
    splitAtBytes?: number;
    /** Deliver the stdout marker as two `data` events split at this offset. */
    splitMarkerAt?: number;
  }> = [];
  /** Emitted before anything else, like a login MOTD. */
  banner: string | null = null;
  /** When true, a real command is left unanswered (still in flight). */
  holdCommands = false;
  /** Writes still answered while `holdCommands` is set (the priming `:`). */
  passThroughWrites = 0;

  write(data: string): void {
    this.writes.push(data);
    const id = MARKER.exec(data)?.[0];
    if (!id) return;
    const step = this.script.length ? this.script.shift() : { rc: 0 };
    if (step?.kill) {
      queueMicrotask(() => this.emit('close'));
      return;
    }
    // Leave a real command pending so a test can abort it mid-flight. The
    // priming `:` is still answered when `passThroughWrites` allows it.
    if (this.holdCommands) {
      if (this.passThroughWrites > 0) this.passThroughWrites -= 1;
      else return;
    }
    if (this.banner !== null) {
      const banner = this.banner;
      this.banner = null;
      queueMicrotask(() => this.emit('data', Buffer.from(banner)));
    }
    queueMicrotask(() => {
      if (step?.stdout) {
        if (step.splitAtBytes !== undefined) {
          // Deliver the answer as two `data` events with the boundary at a raw
          // byte offset — how a real TCP chunk lands, regardless of where the
          // UTF-8 character boundaries are.
          const bytes = Buffer.from(step.stdout, 'utf8');
          this.emit('data', bytes.subarray(0, step.splitAtBytes));
          this.emit('data', bytes.subarray(step.splitAtBytes));
        } else {
          this.emit('data', Buffer.from(step.stdout));
        }
      }
      if (step?.stderr) this.stderr.emit('data', Buffer.from(step.stderr));
      const stdoutMarker = `\n${id}${step?.rc ?? 0}\n`;
      if (step?.splitMarkerAt !== undefined) {
        this.emit('data', Buffer.from(stdoutMarker.slice(0, step.splitMarkerAt)));
        this.emit('data', Buffer.from(stdoutMarker.slice(step.splitMarkerAt)));
      } else {
        this.emit('data', Buffer.from(stdoutMarker));
      }
      this.stderr.emit('data', Buffer.from(`\n${id}\n`));
    });
  }
  end(): void {}
  destroy(): void {
    this.destroyed = true;
    // Real ssh2 I/O is async; a synchronous emit here would race the timeout
    // handler's own rejection instead of losing to it, like the real thing does.
    queueMicrotask(() => this.emit('close'));
  }
}

/**
 * `open()` execs `echo "$SHELL"` first to decide which login command to
 * start the real shell with (see `resolveLoginCommand`). Answering it here
 * with a plain bash path keeps every existing test on the bash branch,
 * exactly like before that probe existed.
 */
function fakeShellProbe(shellPath = '/bin/bash'): EventEmitter & { stderr: EventEmitter } {
  const probe = new EventEmitter() as EventEmitter & { stderr: EventEmitter };
  probe.stderr = new EventEmitter();
  queueMicrotask(() => {
    probe.emit('data', Buffer.from(`${shellPath}\n`));
    probe.emit('close');
  });
  return probe;
}

/**
 * Each `exec()` hands back the next queued channel, so a reopen after the
 * shell dies gets a fresh one — reusing a channel would stack event handlers
 * and duplicate every chunk, which a real connection never does. The
 * `echo "$SHELL"` probe is answered out of band, not from this queue.
 */
function shellFor(...streams: FakeShellStream[]): CommandShell {
  return shellForShell('/bin/bash', streams).shell;
}

/** Like `shellFor`, but lets a test control what `echo "$SHELL"` reports and inspect which login command got exec'd. */
function shellForShell(
  shellPath: string,
  streams: FakeShellStream[],
): { shell: CommandShell; loginCommands: string[] } {
  const queue = [...streams];
  const loginCommands: string[] = [];
  const client = {
    exec: (
      command: string,
      _opts: unknown,
      cb: (err: Error | null, s: unknown) => void,
    ) => {
      if (command === 'echo "$SHELL"') {
        cb(null, fakeShellProbe(shellPath));
        return;
      }
      loginCommands.push(command);
      cb(null, queue.shift() ?? new FakeShellStream());
    },
  };
  return { shell: new CommandShell(client as unknown as Client), loginCommands };
}

describe('CommandShell', () => {
  it('swallows the login banner instead of returning it as output', async () => {
    const stream = new FakeShellStream();
    stream.banner = 'Welcome to Ubuntu 22.04\nLast login: Tue\n';
    const shell = shellFor(stream);

    const res = await shell.run('echo hi');

    // The banner arrives during priming, so the first real command is clean.
    expect(res.stdout).toBe('');
    shell.close();
  });

  it('returns the command output and exit code without the marker lines', async () => {
    const stream = new FakeShellStream();
    const shell = shellFor(stream);
    stream.script = [{ rc: 0 }, { stdout: 'out\n', stderr: 'err\n', rc: 3 }];

    const res = await shell.run('build');

    expect(res.stdout).toBe('out\n');
    expect(res.stderr).toBe('err\n');
    expect(res.exitCode).toBe(3);
    shell.close();
  });

  it('only re-sends cd when the requested base directory changes', async () => {
    const stream = new FakeShellStream();
    const shell = shellFor(stream);

    await shell.run('pwd', { cwd: '/srv/app' });
    await shell.run('pwd', { cwd: '/srv/app' });
    await shell.run('pwd', { cwd: '/other' });

    // Writes: prime, then the three commands.
    const cds = stream.writes.filter((w) => /^cd /m.test(w));
    expect(cds).toHaveLength(2);
    expect(cds[0]).toContain("cd '/srv/app'");
    expect(cds[1]).toContain("cd '/other'");
    shell.close();
  });

  it('always enters an explicitly requested cwd, even when unchanged', async () => {
    // 上一条命令里 `cd frontend` 过，shell 已不在 /srv/app；调用方显式要 /srv/app 就必须切回去。
    const stream = new FakeShellStream();
    const shell = shellFor(stream);

    await shell.run('cd frontend && npm run build', { cwd: '/srv/app' });
    await shell.run('rm -rf dist', { cwd: '/srv/app', forceCwd: true });

    const cds = stream.writes.filter((w) => /^cd '/m.test(w));
    expect(cds).toHaveLength(2);
    expect(cds[1]).toContain("cd '/srv/app'");
    shell.close();
  });

  it('feeds stdin through a heredoc so the markers are not swallowed', async () => {
    const stream = new FakeShellStream();
    const shell = shellFor(stream);

    await shell.run('cat', { input: 'line-1\nline-2\n' });

    const cmd = stream.writes[stream.writes.length - 1];
    expect(cmd).toMatch(/\} <<'__kwork_[a-z0-9]+___stdin'/);
    expect(cmd).toContain('line-1\nline-2\n');
    // The redirect must not also be /dev/null, or stdin would be empty.
    expect(cmd).not.toContain('} < /dev/null');
    shell.close();
  });

  it('reports a shell that exits mid-command, and reopens for the next one', async () => {
    const dying = new FakeShellStream();
    dying.script = [{ rc: 0 }, { kill: true }]; // prime, then `exit` ends it
    const reopened = new FakeShellStream();
    reopened.script = [{ rc: 0 }, { stdout: 'alive\n', rc: 0 }];
    const shell = shellFor(dying, reopened);

    await expect(shell.run('exit 3')).rejects.toThrow(/remote shell exited/);

    // A later call must open a fresh shell rather than stay broken.
    const res = await shell.run('echo alive');
    expect(res.stdout).toBe('alive\n');
    shell.close();
  });

  it('bounds the priming handshake by the caller timeoutMs, not a hardcoded 20s', async () => {
    const stream = new FakeShellStream();
    stream.write = () => {}; // never answers — priming hangs until the timeout fires
    const shell = shellFor(stream);

    await expect(shell.run('echo hi', { timeoutMs: 20 })).rejects.toMatchObject({
      code: 'SSH_HANDSHAKE_TIMEOUT',
      message: expect.stringContaining('20ms'),
    });
    shell.close();
  });

  it('reports a handshake timeout distinctly from a command timeout', async () => {
    const stream = new FakeShellStream();
    stream.write = () => {};
    const shell = shellFor(stream);

    await expect(shell.run('echo hi', { timeoutMs: 20 })).rejects.toThrow(
      /handshake timeout, no command of yours ran yet/,
    );
    shell.close();
  });

  it('flags brokenOpen after a failed handshake, and clears it on the next successful open', async () => {
    const failing = new FakeShellStream();
    failing.write = () => {};
    const recovering = new FakeShellStream();
    const shell = shellFor(failing, recovering);

    await expect(shell.run('echo hi', { timeoutMs: 10 })).rejects.toThrow();
    expect(shell.brokenOpen).toBe(true);

    const res = await shell.run('echo hi');
    expect(res.exitCode).toBe(0);
    expect(shell.brokenOpen).toBe(false);
    shell.close();
  });

  it('sources the account login files itself before handing off to bash, for a tcsh account', async () => {
    const stream = new FakeShellStream();
    const { shell, loginCommands } = shellForShell('/bin/tcsh', [stream]);

    const res = await shell.run('echo hi');

    expect(res.exitCode).toBe(0);
    expect(loginCommands).toHaveLength(1);
    // tcsh can't combine `-l` (source login files) with `-c` (run one command,
    // non-interactively), and `-l` alone goes interactive — not a shell we
    // want holding this channel. So this sources the login files itself.
    expect(loginCommands[0]).toMatch(/^tcsh -f -c '/);
    expect(loginCommands[0]).toContain('source /etc/csh.login');
    expect(loginCommands[0]).toContain('exec bash --login');
    shell.close();
  });

  it('keeps using bash --login directly for a bash account', async () => {
    const stream = new FakeShellStream();
    const { shell, loginCommands } = shellForShell('/bin/bash', [stream]);

    await shell.run('echo hi');

    expect(loginCommands).toEqual(['bash --login']);
    shell.close();
  });

  it('never lets the account shell hold the channel, whatever that shell is', async () => {
    // The framing this class writes is bash syntax (`{ … }`, `__kwork_rc=$?`,
    // `printf … >&2`), so the process reading it has to be bash. An account
    // shell that cannot parse it replies with `Command not found` and our
    // marker never lands, which the caller sees as a handshake timeout — a
    // language mismatch, not a broken host. Every branch of the login command
    // must therefore end in bash; the account's own shell may only run once to
    // load its environment.
    for (const accountShell of ['/bin/tcsh', '/bin/csh', '/bin/zsh', '/bin/fish', '/bin/bash']) {
      const stream = new FakeShellStream();
      const { shell, loginCommands } = shellForShell(accountShell, [stream]);

      await shell.run('echo hi');

      expect(loginCommands).toHaveLength(1);
      expect(loginCommands[0]).toMatch(/bash --login/);
      shell.close();
    }
  });

  it('only probes the shell once per connection, even across reopens', async () => {
    const dying = new FakeShellStream();
    dying.script = [{ rc: 0 }, { kill: true }];
    const reopened = new FakeShellStream();
    let probes = 0;
    const queue = [dying, reopened];
    const client = {
      exec: (
        command: string,
        _opts: unknown,
        cb: (err: Error | null, s: unknown) => void,
      ) => {
        if (command === 'echo "$SHELL"') {
          probes += 1;
          cb(null, fakeShellProbe('/bin/bash'));
          return;
        }
        cb(null, queue.shift() ?? new FakeShellStream());
      },
    };
    const shell = new CommandShell(client as unknown as Client);

    await expect(shell.run('exit 3')).rejects.toThrow(/remote shell exited/);
    await shell.run('echo alive');

    expect(probes).toBe(1);
    shell.close();
  });

  it('keeps a multi-byte character whole when a chunk boundary splits it', async () => {
    const stream = new FakeShellStream();
    const shell = shellFor(stream);
    const text = 'build 完成 — 世界';
    // The command's own output arrives in two chunks, the first ending one
    // byte into the 3-byte `完`. Decoding each chunk on its own would emit a
    // replacement character on both sides of the seam.
    stream.script = [{ rc: 0 }, { stdout: text, rc: 0, splitAtBytes: 7 }];

    const res = await shell.run('ls');

    expect(res.stdout).toBe(text);
    expect(res.stdout).not.toContain('\uFFFD');
    shell.close();
  });

  it('releases a trailing multi-byte character the decoder was still holding', async () => {
    const stream = new FakeShellStream();
    const shell = shellFor(stream);
    // The command ends inside the final character, so the decoder holds the
    // first bytes back and only `end()` can flush them.
    stream.script = [{ rc: 0 }, { stdout: 'done 完', rc: 0, splitAtBytes: 6 }];

    const res = await shell.run('ls');

    expect(res.stdout).toBe('done 完');
    shell.close();
  });

  it('honors a caller-supplied maxOutputBytes above the 512KB default', async () => {
    const stream = new FakeShellStream();
    const shell = shellFor(stream);
    // 600KB is past the default cap but inside the caller's 4MB budget — the
    // whole point of parameterizing it for a whole-tree walk.
    const big = 'x'.repeat(600 * 1024);
    stream.script = [{ rc: 0 }, { stdout: big, rc: 0 }];

    const res = await shell.run('walk', { maxOutputBytes: 4 * 1024 * 1024 });

    expect(res.stdout).toHaveLength(big.length);
    expect(res.truncated).toBe(false);
    shell.close();
  });

  it('still truncates at the default cap when the caller gives no budget', async () => {
    const stream = new FakeShellStream();
    const shell = shellFor(stream);
    stream.script = [{ rc: 0 }, { stdout: 'y'.repeat(600 * 1024), rc: 0 }];

    const res = await shell.run('big');

    expect(res.stdout).toHaveLength(512 * 1024);
    expect(res.truncated).toBe(true);
    shell.close();
  });

  it('still finds a marker split across chunks after the output overran its budget', async () => {
    const stream = new FakeShellStream();
    const shell = shellFor(stream);
    stream.script = [{ rc: 0 }, { stdout: 'y'.repeat(600 * 1024), rc: 0, splitMarkerAt: 8 }];

    const res = await shell.run('big');

    expect(res.stdout).toHaveLength(512 * 1024);
    expect(res.truncated).toBe(true);
    expect(res.exitCode).toBe(0);
    shell.close();
  });

  it('does not flag output that fills the budget exactly as truncated when the marker splits', async () => {
    const stream = new FakeShellStream();
    const shell = shellFor(stream);
    stream.script = [{ rc: 0 }, { stdout: 'y'.repeat(512 * 1024), rc: 0, splitMarkerAt: 8 }];

    const res = await shell.run('exact');

    expect(res.stdout).toHaveLength(512 * 1024);
    expect(res.truncated).toBe(false);
    shell.close();
  });

  it('keeps the head and the latest tail when output overruns the budget', async () => {
    const stream = new FakeShellStream();
    const shell = shellFor(stream);
    const out = 'H'.repeat(300 * 1024) + 'm'.repeat(300 * 1024) + 'T'.repeat(300 * 1024);
    stream.script = [{ rc: 0 }, { stdout: out, rc: 0, splitMarkerAt: 8 }];

    const res = await shell.run('big');

    expect(res.stdout).toHaveLength(512 * 1024);
    expect(res.stdout.startsWith('H'.repeat(256 * 1024))).toBe(true);
    expect(res.stdout.endsWith('T'.repeat(256 * 1024))).toBe(true);
    expect(res.truncated).toBe(true);
    shell.close();
  });

  it('caps CJK output by byte size, not character count', async () => {
    const stream = new FakeShellStream();
    const shell = shellFor(stream);
    // 300K '中' characters is a 900KB UTF-8 string — well over the default
    // 512KB byte budget, but its char count (300K) is well UNDER 512K, so a
    // char-count comparison would leave it untouched.
    stream.script = [{ rc: 0 }, { stdout: '中'.repeat(300 * 1024), rc: 0 }];

    const res = await shell.run('cjk');

    expect(Buffer.byteLength(res.stdout, 'utf8')).toBeLessThanOrEqual(512 * 1024);
    expect(res.truncated).toBe(true);
    shell.close();
  });

  it('drops the shell and rejects when the caller aborts mid-command', async () => {
    const stream = new FakeShellStream();
    const shell = shellFor(stream);
    const controller = new AbortController();
    // Answer the priming write, then hold the real command in flight.
    stream.script = [{ rc: 0 }];
    stream.holdCommands = true;
    stream.passThroughWrites = 1;
    const pending = shell.run('slow', { signal: controller.signal });
    await new Promise((r) => setImmediate(r));

    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: 'EXEC_TIMEOUT' });
    // The shell is torn down so the next call opens a fresh one.
    expect(stream.destroyed).toBe(true);
    shell.close();
  });

  it('rejects immediately when the signal is already aborted', async () => {
    const stream = new FakeShellStream();
    const shell = shellFor(stream);
    const controller = new AbortController();
    controller.abort();

    await expect(shell.run('anything', { signal: controller.signal })).rejects.toMatchObject({
      code: 'EXEC_TIMEOUT',
    });
    shell.close();
  });
});
