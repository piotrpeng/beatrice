/**
 * Pool behaviour that the file tree depends on: one handshake per host across
 * many operations, concurrent callers sharing that one connect, and a dropped
 * connection healing itself instead of surfacing as an error.
 */

import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';

import type { Client } from 'ssh2';

import { SshDiagError, sftpErrorDiag } from '../src/ssh2/connect.js';
import { SshPool } from '../src/ssh2/pool.js';
import type { HostEntry } from '../src/hoststore.js';

const HOST: HostEntry = { id: 'web-1', host: '10.0.0.1', port: 22, user: 'deploy', auth: 'key' };

/** A command channel that never finishes, so only a timeout can end it. */
class HangingStream extends EventEmitter {
  readonly stderr = new EventEmitter();
  signalled: string | null = null;
  closed = false;
  write(): void {}
  end(): void {}
  signal(name: string): void {
    this.signalled = name;
  }
  close(): void {
    this.closed = true;
  }
}

/** `open()` execs this to pick the login command before execing the real persistent shell. */
const SHELL_PROBE_COMMAND = 'echo "$SHELL"';

/**
 * SFTP session stand-in. Records `end()` so a test can prove the pool's budget
 * actually cancelled the operation rather than merely reporting a timeout while
 * the request kept occupying the remote side. `end()` emits `close` the way
 * ssh2 does — that event is what makes the pool drop its cached session so the
 * next call opens a fresh one.
 */
class SftpStub extends EventEmitter {
  ended = false;
  end(): void {
    this.ended = true;
    this.emit('close');
  }
}

/** Instant stand-in for the shell-family probe: reports a plain bash account. */
class ProbeStream extends EventEmitter {
  readonly stderr = new EventEmitter();
  constructor() {
    super();
    queueMicrotask(() => {
      this.emit('data', Buffer.from('/bin/bash\n'));
      this.emit('close');
    });
  }
}

/** Minimal stand-in for an ssh2 Client: emits events, records `end()`. */
class FakeClient extends EventEmitter {
  ended = false;
  execCalls = 0;
  shellCalls = 0;
  lastStream: HangingStream | null = null;
  /** Every command sshd was handed, in order (probe and shell-open included). */
  commands: string[] = [];
  /** Set to hand a one-off `exec` (e.g. `pool.exec`) a channel; default hangs. */
  onExec: ((command: string) => HangingStream | Error) | null = null;
  /** Set to hand the persistent shell's own open (`command-shell.ts`) a channel or fail it; default: hangs. */
  onShell: (() => HangingStream | Error) | null = null;
  /** SFTP sessions handed out, so a budget test can assert one was closed. */
  sftpSessions: SftpStub[] = [];
  end(): void {
    this.ended = true;
    this.emit('close');
  }
  sftp(cb: (err: Error | null, sftp?: unknown) => void): void {
    const session = new SftpStub();
    this.sftpSessions.push(session);
    cb(null, session);
  }
  exec(
    command: string,
    _opts: unknown,
    cb: (err: Error | null, stream?: unknown) => void,
  ): void {
    this.commands.push(command);
    if (command === SHELL_PROBE_COMMAND) {
      cb(null, new ProbeStream());
      return;
    }
    // command-shell.ts execs `bash --login` (for this probe result) to open
    // the persistent shell it reuses across `pool.run` calls; anything else
    // is a one-off `pool.exec`/`pool.execStream` command.
    if (command === 'bash --login') {
      this.shellCalls += 1;
      const result = this.onShell ? this.onShell() : new HangingStream();
      if (result instanceof Error) {
        cb(result);
        return;
      }
      cb(null, result);
      return;
    }
    this.execCalls += 1;
    const result = this.onExec ? this.onExec(command) : new HangingStream();
    if (result instanceof Error) {
      cb(result);
      return;
    }
    this.lastStream = result;
    cb(null, result);
  }
}

function makePool(opts: { onConnect?: () => void; now?: () => number } = {}) {
  const clients: FakeClient[] = [];
  const pool = new SshPool({
    home: '/home/op',
    now: opts.now,
    connect: async () => {
      opts.onConnect?.();
      const client = new FakeClient();
      clients.push(client);
      return client as unknown as Client;
    },
  });
  return { pool, clients };
}

describe('SshPool', () => {
  it('reuses one connection across many operations', async () => {
    let connects = 0;
    const { pool } = makePool({ onConnect: () => (connects += 1) });

    for (let i = 0; i < 20; i += 1) {
      await pool.withClient(HOST, async () => i);
    }

    expect(connects).toBe(1);
    expect(pool.size()).toBe(1);
    pool.closeAll();
  });

  it('dedupes concurrent first-use onto a single connect', async () => {
    let connects = 0;
    const { pool } = makePool({ onConnect: () => (connects += 1) });

    await Promise.all(
      Array.from({ length: 8 }, () => pool.withClient(HOST, async () => 'ok')),
    );

    expect(connects).toBe(1);
    pool.closeAll();
  });

  it('evicts and retries once when the connection was already dead', async () => {
    let connects = 0;
    const { pool, clients } = makePool({ onConnect: () => (connects += 1) });

    await pool.withClient(HOST, async () => 'warm');
    // Simulate a socket dropped while idle: the client is gone but the pool
    // has not noticed yet, exactly what a NAT timeout looks like.
    clients[0].emit('close');

    const result = await pool.withClient(HOST, async () => 'healed');

    expect(result).toBe('healed');
    expect(connects).toBe(2);
    pool.closeAll();
  });

  it('keeps the replacement when another operation reports the old connection lost', async () => {
    const { pool, clients } = makePool();
    const old = await pool.withClient(HOST, async (client) => client);
    let entered!: () => void;
    let release!: () => void;
    const inFlight = new Promise<void>((resolve) => { entered = resolve; });
    const finish = new Promise<void>((resolve) => { release = resolve; });
    const delayed = pool.withClient(HOST, async (client) => {
      if (client === old) {
        entered();
        await finish;
        throw new SshDiagError('SSH_CONNECT_FAILED', 'old connection lost');
      }
      return client;
    });

    await inFlight;
    clients[0].emit('close');
    const replacement = await pool.withClient(HOST, async (client) => client);
    release();
    expect(await delayed).toBe(replacement);
    expect(clients).toHaveLength(2);
    pool.closeAll();
  });

  it('does not retry terminal auth failures', async () => {
    let attempts = 0;
    const { pool } = makePool();

    await expect(
      pool.withClient(HOST, async () => {
        attempts += 1;
        throw new SshDiagError('SSH_AUTH_FAILED', 'bad key');
      }),
    ).rejects.toThrow('bad key');

    expect(attempts).toBe(1);
    pool.closeAll();
  });

  it('reaps a connection left idle past the timeout', async () => {
    let clock = 0;
    const { pool, clients } = makePool({ now: () => clock });

    await pool.withClient(HOST, async () => 'ok');
    expect(pool.size()).toBe(1);

    clock += 10 * 60_000;
    // Reach the private reaper the way the interval does.
    (pool as unknown as { reapIdle(): void }).reapIdle();

    expect(pool.size()).toBe(0);
    expect(clients[0].ended).toBe(true);
    pool.closeAll();
  });

  it('keeps an execStream channel open until kill, and evict kills it', async () => {
    const { pool, clients } = makePool();
    await pool.withClient(HOST, async () => 'warm');

    const handle = await pool.execStream(HOST, 'node file-service.mjs');
    expect(clients[0].execCalls).toBe(1);
    expect(clients[0].lastStream?.closed).toBe(false);

    handle.write('{"id":1,"method":"handshake"}\n');
    handle.kill();
    expect(clients[0].lastStream?.closed).toBe(true);

    const handle2 = await pool.execStream(HOST, 'node file-service.mjs');
    expect(handle2).toBeTruthy();
    pool.release(HOST.id);
    expect(clients[0].lastStream?.closed).toBe(true);
    pool.closeAll();
  });

  it('times out a command that never finishes, instead of hanging forever', async () => {
    const { pool, clients } = makePool();

    await expect(pool.exec(HOST, 'sleep infinity', { timeoutMs: 20 })).rejects.toMatchObject({
      code: 'EXEC_TIMEOUT',
    });

    // The channel is released even though the remote process may live on.
    expect(clients[0].lastStream?.closed).toBe(true);
    pool.closeAll();
  });

  it('bounds an SFTP operation that the peer never answers', async () => {
    const { pool, clients } = makePool();

    // ssh2 has no per-request timeout, so a dropped answer would hang forever.
    // The budget must close the SFTP session and reject.
    await expect(
      pool.withSftp(HOST, () => new Promise<never>(() => {}), undefined, { timeoutMs: 20 }),
    ).rejects.toMatchObject({ code: 'EXEC_TIMEOUT' });

    expect(clients[0].sftpSessions[0]?.ended).toBe(true);
    // Only the SFTP channel goes; the SSH connection stays usable.
    expect(clients[0].ended).toBe(false);
    expect(pool.size()).toBe(1);
    pool.closeAll();
  });

  it('reopens the SFTP session after a budget closed one', async () => {
    const { pool, clients } = makePool();

    await expect(
      pool.withSftp(HOST, () => new Promise<never>(() => {}), undefined, { timeoutMs: 20 }),
    ).rejects.toMatchObject({ code: 'EXEC_TIMEOUT' });

    const result = await pool.withSftp(HOST, async () => 'ok');

    expect(result).toBe('ok');
    expect(clients[0].sftpSessions).toHaveLength(2);
    pool.closeAll();
  });

  it('fails an already-aborted SFTP call before opening a channel', async () => {
    const { pool, clients } = makePool();
    const controller = new AbortController();
    controller.abort();

    await expect(
      pool.withSftp(HOST, async () => 'never', undefined, { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'EXEC_TIMEOUT' });

    expect(clients[0]?.sftpSessions ?? []).toHaveLength(0);
    pool.closeAll();
  });

  it('aborts an in-flight SFTP call when the requester disconnects', async () => {
    const { pool, clients } = makePool();
    const controller = new AbortController();

    const pending = pool.withSftp(HOST, () => new Promise<never>(() => {}), undefined, {
      signal: controller.signal,
    });
    // Let the session open before pulling it out from under the operation.
    await new Promise((r) => setTimeout(r, 0));
    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: 'EXEC_TIMEOUT' });
    expect(clients[0].sftpSessions[0]?.ended).toBe(true);
    pool.closeAll();
  });

  it('does not evict the connection when an SFTP budget expires', async () => {
    let connects = 0;
    const { pool } = makePool({ onConnect: () => (connects += 1) });

    await expect(
      pool.withSftp(HOST, () => new Promise<never>(() => {}), undefined, { timeoutMs: 20 }),
    ).rejects.toMatchObject({ code: 'EXEC_TIMEOUT' });
    await pool.withClient(HOST, async () => 'still here');

    // A slow SFTP call is not a lost connection: no reconnect, no retry storm.
    expect(connects).toBe(1);
    pool.closeAll();
  });

  it('keeps the connection when SFTP answers "no such file"', async () => {
    let connects = 0;
    let attempts = 0;
    const { pool } = makePool({ onConnect: () => (connects += 1) });

    // ssh2 在服务端回了 STATUS 时给 err 挂数字 code（2 = no such file）：连接是好的。
    const noSuchFile = Object.assign(new Error('No such file'), { code: 2 });
    await expect(
      pool.withSftp(HOST, async () => {
        attempts += 1;
        throw sftpErrorDiag(noSuchFile);
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL' });
    await pool.withClient(HOST, async () => 'still here');

    expect(attempts).toBe(1);
    expect(connects).toBe(1);
    pool.closeAll();
  });

  it('classifies SFTP errors without a status code as a lost connection', () => {
    expect(sftpErrorDiag(new Error('No response from server')).code).toBe('SSH_CONNECT_FAILED');
    expect(sftpErrorDiag(Object.assign(new Error('Permission denied'), { code: 3 })).code).toBe('INTERNAL');
  });

  it('never re-runs a command when the connection drops', async () => {
    const { pool, clients } = makePool();
    // Warm the pool, then make every exec look like a mid-command disconnect
    // (a dropped socket, not a refused channel — those are queued, not retried).
    await pool.withClient(HOST, async () => 'warm');
    clients[0].onExec = () => new Error('read ECONNRESET');

    await expect(pool.exec(HOST, 'git push', { timeoutMs: 1000 })).rejects.toThrow(/ECONNRESET/);

    // One attempt only: retrying could push twice and report a single success.
    expect(clients[0].execCalls).toBe(1);
    expect(clients).toHaveLength(1);
    pool.closeAll();
  });

  it('waits for a channel slot instead of failing when sshd is at MaxSessions', async () => {
    const { pool, clients } = makePool();
    await pool.withClient(HOST, async () => 'warm');

    // sshd refuses the first two channel opens, then a slot frees up.
    let refusals = 2;
    clients[0].onExec = () => {
      if (refusals > 0) {
        refusals -= 1;
        return new Error('(SSH) Channel open failure: open failed');
      }
      const stream = new HangingStream();
      queueMicrotask(() => stream.emit('close', 0));
      return stream;
    };

    const res = await pool.exec(HOST, 'ls', { timeoutMs: 5000 });

    expect(res.exitCode).toBe(0);
    expect(clients[0].execCalls).toBe(3);
    // A full channel table is not a broken connection — it must survive.
    expect(pool.size()).toBe(1);
    expect(clients).toHaveLength(1);
    pool.closeAll();
  });

  it('evicts the whole connection when the persistent shell fails to open', async () => {
    const { pool, clients } = makePool();
    await pool.withClient(HOST, async () => 'warm'); // connection is live

    clients[0].onShell = () => new Error('(SSH) Channel open failure: administratively prohibited');

    await expect(pool.run(HOST, 'echo hi')).rejects.toThrow(/administratively prohibited/);

    // A shell that never opened means this connection can't hand out session
    // channels any more — replace it, don't leave the dead shell cached on it.
    expect(pool.size()).toBe(0);
    expect(clients[0].ended).toBe(true);
    pool.closeAll();
  });

  it('release drops a host whose credentials changed', async () => {
    const { pool, clients } = makePool();
    await pool.withClient(HOST, async () => 'ok');

    pool.release(HOST.id);

    expect(pool.size()).toBe(0);
    expect(clients[0].ended).toBe(true);
    pool.closeAll();
  });

  it('rejects an already-aborted exec before opening a channel', async () => {
    const { pool, clients } = makePool();
    await pool.withClient(HOST, async () => 'warm');

    const controller = new AbortController();
    controller.abort();

    await expect(pool.exec(HOST, 'find /', { signal: controller.signal })).rejects.toMatchObject({
      code: 'EXEC_TIMEOUT',
      message: 'command aborted (client disconnected)',
    });
    expect(clients[0].execCalls).toBe(0);
    pool.closeAll();
  });

  it('aborts an in-flight exec and closes its channel when the signal fires', async () => {
    const { pool, clients } = makePool();
    await pool.withClient(HOST, async () => 'warm'); // connection is live

    const controller = new AbortController();
    const pending = pool.exec(HOST, 'find /', { signal: controller.signal });
    // Let exec reach the channel before aborting, so this tests cancellation
    // of a running command rather than the pre-flight guard above.
    await new Promise((resolve) => setImmediate(resolve));
    expect(clients[0].execCalls).toBe(1);

    controller.abort();

    await expect(pending).rejects.toMatchObject({
      code: 'EXEC_TIMEOUT',
      message: 'command aborted (client disconnected)',
    });
    // The exec channel is closed, same best-effort teardown as the timeout path.
    expect(clients[0].lastStream?.closed).toBe(true);
    expect(clients[0].lastStream?.signalled).toBe('KILL');
    pool.closeAll();
  });
});

describe('posix-shell dispatch on the exec channel', () => {
  // sshd runs an exec command as the account's own login shell, which is not
  // POSIX on a tcsh/csh/fish host. Anything on `pool.exec` / `pool.execStream`
  // must therefore go through `sh -c '<script>'`, or a tcsh account reparses it
  // and drops the command. See `withPosixShell` in ssh2/connect.ts.

  it('wraps a pool.exec command in `sh -c`', async () => {
    const { pool, clients } = makePool();
    await pool.withClient(HOST, async () => 'warm');

    void pool.exec(HOST, 'find . -maxdepth 1', { timeoutMs: 50 }).catch(() => {});
    await new Promise((resolve) => setImmediate(resolve));

    expect(clients[0].commands).toContain("sh -c 'find . -maxdepth 1'");
    pool.closeAll();
  });

  it('wraps a daemon start, keeping the `VAR=val node …` form inside the script', async () => {
    const { pool, clients } = makePool();
    await pool.withClient(HOST, async () => 'warm');

    const handle = await pool.execStream(
      HOST,
      "KWORK_FS_PIDFILE='/h/.kwork-fs/5/file-service.pid' '/h/node' '/h/file-service.mjs'",
    );
    expect(clients[0].commands).toContain(
      "sh -c 'KWORK_FS_PIDFILE='\\''/h/.kwork-fs/5/file-service.pid'\\'' '\\''/h/node'\\'' '\\''/h/file-service.mjs'\\'''",
    );
    handle.kill();
    pool.closeAll();
  });

  it('round-trips a script that itself contains single quotes', async () => {
    const { pool, clients } = makePool();
    await pool.withClient(HOST, async () => 'warm');

    // A real caller (grep's exclude list) embeds single-quoted arguments.
    void pool.exec(HOST, "grep -rnI --exclude-dir='.git' -e 'x' .", { timeoutMs: 50 }).catch(() => {});
    await new Promise((resolve) => setImmediate(resolve));

    const sent = clients[0].commands.at(-1) ?? '';
    // The wrap must survive the embedded quotes: the outer sh -c arg decodes
    // back to exactly the caller's script, and the shell these run under is sh.
    expect(sent.startsWith('sh -c ')).toBe(true);
    expect(sent).toContain(`--exclude-dir='\\''.git'\\''`);
    pool.closeAll();
  });

  it('leaves pool.run on its own bash login shell, unwrapped', async () => {
    const { pool, clients } = makePool();
    // command-shell.ts opens the persistent shell with `bash --login`; wrapping
    // it would break the open, so `run` must not go through withPosixShell.
    await pool.run(HOST, 'echo hi', { timeoutMs: 50 }).catch(() => {});
    expect(clients[0].commands).toContain('bash --login');
    pool.closeAll();
  });
});

/**
 * The internal shell: a second long-lived shell for a tool's own commands
 * (tree/grep/mkdir/read/write), so a repeated small command costs a write
 * instead of a fresh exec channel — while the user's `ssh_exec` shell stays
 * separate and stateful.
 */
const INTERNAL_MARKER = /__kwork_[a-z0-9]+__/;

/** Scripted persistent shell that speaks the marker framing `runInternal` needs. */
class ScriptedShell extends EventEmitter {
  readonly stderr = new EventEmitter();
  readonly writes: string[] = [];
  /** Answer for each command in order (first write is the shell's priming `:`). */
  script: Array<{ stdout?: string; rc?: number }> = [];
  /** Delay before answering a real command, so "busy" can be observed. */
  delayMs = 0;
  destroyed = false;
  write(data: string): void {
    this.writes.push(data);
    const id = INTERNAL_MARKER.exec(data)?.[0];
    if (!id) return;
    const step = this.script.length ? this.script.shift() : { rc: 0 };
    const answer = (): void => {
      if (step?.stdout) this.emit('data', Buffer.from(step.stdout, 'utf8'));
      this.emit('data', Buffer.from(`\n${id}${step?.rc ?? 0}\n`));
      this.stderr.emit('data', Buffer.from(`\n${id}\n`));
    };
    // Only real commands (the `sh -c` ones) are delayed; the priming `:` and
    // any settle must stay instant or the test would just be a timeout dance.
    if (this.delayMs > 0 && data.includes('sh -c')) setTimeout(answer, this.delayMs);
    else queueMicrotask(answer);
  }
  end(): void {}
  destroy(): void {
    this.destroyed = true;
    queueMicrotask(() => this.emit('close'));
  }
}

class InternalClient extends EventEmitter {
  /** Dedicated exec channels opened (the busy-fallback path), by command. */
  execChannels: string[] = [];
  /** Every persistent shell opened, in order (user shell, then internal shell). */
  shells: ScriptedShell[] = [];
  /** A plain one-off channel reply, so a fallback `exec` resolves. */
  execReply = { stdout: '', stderr: '', exitCode: 0 };
  end(): void {
    this.emit('close');
  }
  exec(command: string, _opts: unknown, cb: (err: Error | null, stream?: unknown) => void): void {
    if (command === SHELL_PROBE_COMMAND) {
      cb(null, new ProbeStream());
      return;
    }
    if (command === 'bash --login') {
      const shell = new ScriptedShell();
      this.shells.push(shell);
      cb(null, shell);
      return;
    }
    this.execChannels.push(command);
    const stream = new EventEmitter() as EventEmitter & Record<string, unknown>;
    stream.stderr = new EventEmitter();
    stream.write = () => true;
    stream.end = () => {};
    cb(null, stream);
    setImmediate(() => {
      if (this.execReply.stdout) stream.emit('data', Buffer.from(this.execReply.stdout, 'utf8'));
      stream.emit('close', this.execReply.exitCode);
    });
  }
}

function makeInternalPool() {
  const clients: InternalClient[] = [];
  const pool = new SshPool({
    home: '/home/op',
    connect: async () => {
      const client = new InternalClient();
      clients.push(client);
      return client as unknown as Client;
    },
  });
  return { pool, clients };
}

describe('runInternal', () => {
  it('runs on a persistent shell instead of opening an exec channel', async () => {
    const { pool, clients } = makeInternalPool();

    await pool.runInternal(HOST, 'printf %s "$HOME"');

    expect(clients[0].shells).toHaveLength(1);
    expect(clients[0].execChannels).toHaveLength(0);
    pool.closeAll();
  });

  it('wraps the script in `sh -c` so `cd`/`exit` stay inside a subshell', async () => {
    const { pool, clients } = makeInternalPool();

    await pool.runInternal(HOST, "cd /etc || exit 66; find . -maxdepth 1");

    const sent = clients[0].shells[0].writes.at(-1) ?? '';
    expect(sent).toContain("sh -c 'cd /etc || exit 66; find . -maxdepth 1'");
    pool.closeAll();
  });

  it('does not touch the user shell for its own commands', async () => {
    const { pool, clients } = makeInternalPool();
    // Open the user shell first, then run an internal command.
    await pool.run(HOST, 'echo user', { timeoutMs: 20 }).catch(() => {});
    await pool.runInternal(HOST, 'true');

    expect(clients[0].shells).toHaveLength(2);
    // The internal command landed on the second shell, never the first.
    expect(clients[0].shells[0].writes.some((w) => w.includes('sh -c'))).toBe(false);
    expect(clients[0].shells[1].writes.some((w) => w.includes('sh -c'))).toBe(true);
    pool.closeAll();
  });

  it('falls back to a dedicated exec channel when the internal shell is busy', async () => {
    const { pool, clients } = makeInternalPool();
    // Hold the shell open for 200ms so the second call sees it busy.
    const release = (): void => {
      const shell = clients[0]?.shells[0];
      if (shell) shell.delayMs = 200;
    };
    // The client (and its shell) only exists after the first acquire, so arm
    // the delay from inside the connect path via a microtask race.
    const first = pool.runInternal(HOST, 'sleep 0');
    await new Promise((r) => setImmediate(r));
    release();
    // Re-issue a first command that will now be held, then a second one.
    const held = pool.runInternal(HOST, 'slow');
    await new Promise((r) => setImmediate(r));

    const second = await pool.runInternal(HOST, 'echo second');

    expect(clients[0].execChannels).toHaveLength(1);
    expect(second.exitCode).toBe(0);
    await Promise.allSettled([first, held]);
    pool.closeAll();
  });

  it('rejects an already-aborted internal command without opening anything', async () => {
    const { pool, clients } = makeInternalPool();
    const controller = new AbortController();
    controller.abort();

    await expect(
      pool.runInternal(HOST, 'find /', { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'EXEC_TIMEOUT' });
    expect(clients).toHaveLength(0);
    pool.closeAll();
  });

  it('closes the internal shell when the connection is evicted', async () => {
    const { pool, clients } = makeInternalPool();
    await pool.runInternal(HOST, 'true');
    const shell = clients[0].shells[0];

    pool.release(HOST.id);

    expect(shell.destroyed).toBe(true);
    pool.closeAll();
  });
});

/** A persistent shell that answers every framed command with rc 0, like a healthy bash. */
class AnsweringShell extends HangingStream {
  write(data?: string): void {
    const id = /__kwork_[a-z0-9]+__/.exec(data ?? "")?.[0];
    if (!id) return;
    queueMicrotask(() => {
      this.emit('data', Buffer.from(`\n${id}0\n`));
      this.stderr.emit('data', Buffer.from(`\n${id}\n`));
    });
  }
}

describe('SshPool.run shellReset', () => {
  it('flags the first command after the shell was silently replaced, and only that one', async () => {
    const clients: FakeClient[] = [];
    const pool = new SshPool({
      home: '/home/op',
      connect: async () => {
        const client = new FakeClient();
        client.onShell = () => new AnsweringShell();
        clients.push(client);
        return client as unknown as Client;
      },
    });

    expect((await pool.run(HOST, 'cd /tmp')).shellReset).toBe(false);
    expect((await pool.run(HOST, 'pwd')).shellReset).toBe(false);

    // Connection dropped while idle (reaper, NAT timeout): next run gets a new shell.
    clients[0].emit('close');
    expect((await pool.run(HOST, 'pwd')).shellReset).toBe(true);
    expect((await pool.run(HOST, 'pwd')).shellReset).toBe(false);
    expect(clients).toHaveLength(2);
    pool.closeAll();
  });
});
