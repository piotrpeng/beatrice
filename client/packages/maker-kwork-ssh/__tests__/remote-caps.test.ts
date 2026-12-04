/**
 * Stat-dialect detection: one probe per (pool, host), cached, and loud on
 * failure. The thing this guards against is silent: a swallowed detection
 * failure that defaults to some dialect would hand the write path a
 * fabricated mtime, which is exactly what overwrite-protection depends on
 * being real.
 */

import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';

import type { Client } from 'ssh2';

import { SshDiagError } from '../src/ssh2/connect.js';
import { SshPool } from '../src/ssh2/pool.js';
import { getRemoteCaps, statSizeMtimeCmd } from '../src/ssh2/remote-caps.js';
import type { HostEntry } from '../src/hoststore.js';

const HOST: HostEntry = { id: 'web-1', host: '10.0.0.1', port: 22, user: 'deploy', auth: 'key' };

/** Marker `pool.run` → `CommandShell` writes: `\n<id><rc>\n` on stdout, `\n<id>\n` on stderr. */
const MARKER = /__kwork_[a-z0-9]+__/;

/**
 * Same framing contract as command-shell.test.ts's fake: answer each write
 * with scripted output followed by the markers a real shell would print.
 */
class FakeShellStream extends EventEmitter {
  readonly stderr = new EventEmitter();
  readonly writes: string[] = [];
  /** Answer for each command in order; the first is always the shell's own priming `:`. */
  script: Array<{ stdout?: string; rc?: number }> = [];

  write(data: string): void {
    this.writes.push(data);
    const id = MARKER.exec(data)?.[0];
    if (!id) return;
    const step = this.script.length ? this.script.shift() : { rc: 0 };
    queueMicrotask(() => {
      if (step?.stdout) this.emit('data', Buffer.from(step.stdout));
      this.emit('data', Buffer.from(`\n${id}${step?.rc ?? 0}\n`));
      this.stderr.emit('data', Buffer.from(`\n${id}\n`));
    });
  }
  end(): void {}
  destroy(): void {
    queueMicrotask(() => this.emit('close'));
  }
}

/**
 * `open()` execs `echo "$SHELL"` first to pick the login command (see
 * command-shell.ts's `resolveLoginCommand`) before it execs the real
 * persistent shell — answer that probe out of band so it never lands in
 * `stream.writes`, which every assertion here counts against the real shell.
 */
function fakeShellProbe(): EventEmitter & { stderr: EventEmitter } {
  const probe = new EventEmitter() as EventEmitter & { stderr: EventEmitter };
  probe.stderr = new EventEmitter();
  queueMicrotask(() => {
    probe.emit('data', Buffer.from('/bin/bash\n'));
    probe.emit('close');
  });
  return probe;
}

/** ssh2 Client stand-in whose `exec()` hands back one scripted stream. */
function makeFakeClient(stream: FakeShellStream) {
  const client = new EventEmitter() as EventEmitter & Record<string, unknown>;
  client.end = () => client.emit('close');
  client.exec = (
    command: string,
    _opts: unknown,
    cb: (err: Error | null, s: unknown) => void,
  ) => cb(null, command === 'echo "$SHELL"' ? fakeShellProbe() : stream);
  return client as unknown as Client;
}

function poolWith(stream: FakeShellStream): SshPool {
  return new SshPool({ home: '/home/op', connect: async () => makeFakeClient(stream) });
}

/**
 * The internal shell receives each script wrapped as `sh -c '<script>'` (so a
 * non-POSIX account shell cannot reparse it — see `withPosixShell`); undo just
 * that outer wrap so assertions can match the script the module actually built.
 */
function unwrap(block: string): string {
  const line = /^sh -c (.*)$/m.exec(block);
  if (!line) return block;
  const quoted = line[1].trim();
  if (!quoted.startsWith("'") || !quoted.endsWith("'")) return quoted;
  return quoted.slice(1, -1).replace(/'\\''/g, "'");
}

describe('getRemoteCaps', () => {
  it('detects the GNU dialect', async () => {
    const stream = new FakeShellStream();
    stream.script = [{ rc: 0 }, { stdout: 'GNU 123 456\n', rc: 0 }];
    const pool = poolWith(stream);

    const caps = await getRemoteCaps(pool, HOST);

    expect(caps).toEqual({ statDialect: 'gnu' });
    // One command sent besides the shell's own priming `:`.
    expect(unwrap(stream.writes[1])).toContain("stat -c '%s %Y' /dev/null");
    pool.closeAll();
  });

  it('falls back to the BSD dialect when GNU is unavailable', async () => {
    const stream = new FakeShellStream();
    stream.script = [{ rc: 0 }, { stdout: 'BSD 123 456\n', rc: 0 }];
    const pool = poolWith(stream);

    const caps = await getRemoteCaps(pool, HOST);

    expect(caps).toEqual({ statDialect: 'bsd' });
    expect(unwrap(stream.writes[1])).toContain("stat -f '%z %m' /dev/null");
    pool.closeAll();
  });

  it("declares 'none' when the remote has neither stat dialect", async () => {
    const stream = new FakeShellStream();
    stream.script = [{ rc: 0 }, { stdout: 'NONE\n', rc: 0 }];
    const pool = poolWith(stream);

    const caps = await getRemoteCaps(pool, HOST);

    expect(caps).toEqual({ statDialect: 'none' });
    pool.closeAll();
  });

  it('rejects with a clear SshDiagError when the probe channel itself fails, never defaulting to a dialect', async () => {
    const client = new EventEmitter() as EventEmitter & Record<string, unknown>;
    client.end = () => client.emit('close');
    client.exec = (_command: string, _opts: unknown, cb: (err: Error) => void) =>
      cb(new Error('(SSH) Channel open failure: administratively prohibited'));
    const pool = new SshPool({ home: '/home/op', connect: async () => client as unknown as Client });

    await expect(getRemoteCaps(pool, HOST)).rejects.toBeInstanceOf(SshDiagError);
    pool.closeAll();
  });

  it('rejects with a clear SshDiagError on unrecognized probe output, never defaulting to a dialect', async () => {
    const stream = new FakeShellStream();
    stream.script = [{ rc: 0 }, { stdout: 'this is not one of the three answers\n', rc: 0 }];
    const pool = poolWith(stream);

    await expect(getRemoteCaps(pool, HOST)).rejects.toMatchObject({
      name: 'SshDiagError',
      code: 'INTERNAL',
    });
    pool.closeAll();
  });

  it('probes once per (pool, host) — a second call reuses the cached result instead of issuing a second pool.run', async () => {
    const stream = new FakeShellStream();
    stream.script = [{ rc: 0 }, { stdout: 'GNU 1 2\n', rc: 0 }];
    const pool = poolWith(stream);

    const first = await getRemoteCaps(pool, HOST);
    const second = await getRemoteCaps(pool, HOST);

    expect(second).toEqual(first);
    // priming `:` + exactly one probe command, even though we asked twice.
    expect(stream.writes).toHaveLength(2);
    pool.closeAll();
  });

  it('dedupes concurrent first-use callers onto a single probe', async () => {
    const stream = new FakeShellStream();
    stream.script = [{ rc: 0 }, { stdout: 'GNU 1 2\n', rc: 0 }];
    const pool = poolWith(stream);

    const [a, b, c] = await Promise.all([
      getRemoteCaps(pool, HOST),
      getRemoteCaps(pool, HOST),
      getRemoteCaps(pool, HOST),
    ]);

    expect(a).toEqual({ statDialect: 'gnu' });
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    expect(stream.writes).toHaveLength(2);
    pool.closeAll();
  });

  it('does not leak the cache across different pool instances for the same host id', async () => {
    const streamA = new FakeShellStream();
    streamA.script = [{ rc: 0 }, { stdout: 'GNU 1 2\n', rc: 0 }];
    const poolA = poolWith(streamA);
    await getRemoteCaps(poolA, HOST);

    const streamB = new FakeShellStream();
    streamB.script = [{ rc: 0 }, { stdout: 'BSD 3 4\n', rc: 0 }];
    const poolB = poolWith(streamB);

    const capsB = await getRemoteCaps(poolB, HOST);

    expect(capsB).toEqual({ statDialect: 'bsd' });
    // poolB issued its own probe rather than reading poolA's cache.
    expect(streamB.writes).toHaveLength(2);
    poolA.closeAll();
    poolB.closeAll();
  });

  it('re-probes when the same host id is repointed at a different host/port', async () => {
    // ssh_host_update can repoint an existing id at a different box (e.g.
    // reimaged from BSD to GNU) without changing its id — the cache key must
    // include host/port so that repoint is a cache miss, not a stale hit.
    const stream = new FakeShellStream();
    stream.script = [{ rc: 0 }, { stdout: 'GNU 1 2\n', rc: 0 }, { stdout: 'BSD 3 4\n', rc: 0 }];
    const pool = poolWith(stream);

    const first = await getRemoteCaps(pool, HOST);
    const second = await getRemoteCaps(pool, { ...HOST, host: '10.0.0.2' });

    expect(first).toEqual({ statDialect: 'gnu' });
    expect(second).toEqual({ statDialect: 'bsd' });
    // priming + two separate probes, even though the host id didn't change.
    expect(stream.writes).toHaveLength(3);
    pool.closeAll();
  });

  it('does not poison the cache with a permanent failure — a later call can still succeed', async () => {
    const stream = new FakeShellStream();
    stream.script = [{ rc: 0 }, { stdout: 'garbage\n', rc: 0 }, { stdout: 'GNU 1 2\n', rc: 0 }];
    const pool = poolWith(stream);

    await expect(getRemoteCaps(pool, HOST)).rejects.toThrow();
    const recovered = await getRemoteCaps(pool, HOST);

    expect(recovered).toEqual({ statDialect: 'gnu' });
    pool.closeAll();
  });
});

describe('statSizeMtimeCmd', () => {
  it('uses GNU stat flags for the gnu dialect, with a caller-supplied path expression', () => {
    const cmd = statSizeMtimeCmd({ statDialect: 'gnu' }, '"$f"');

    expect(cmd).toContain("stat -c '%s %Y'");
    expect(cmd).toContain('-- "$f"');
  });

  it('uses BSD stat flags for the bsd dialect', () => {
    const cmd = statSizeMtimeCmd({ statDialect: 'bsd' }, '"$f"');

    expect(cmd).toContain("stat -f '%z %m'");
    expect(cmd).toContain('-- "$f"');
  });

  it('falls back to wc -c plus a numerically-guarded date -r for the none dialect', () => {
    const cmd = statSizeMtimeCmd({ statDialect: 'none' }, '"$f"');

    expect(cmd).toContain('wc -c');
    expect(cmd).toContain('date -r');
    // The guard that turns a wrong-dialect (BSD-style) `date -r` epoch parse
    // into a loud failure instead of a silently wrong mtime.
    expect(cmd).toContain('case "$mt" in \'\'|*[!0-9]*) exit 1;;');
  });

  it('passes the path expression through as-is, trusting the caller already quoted it', () => {
    const cmd = statSizeMtimeCmd({ statDialect: 'gnu' }, '"$weird var"');

    expect(cmd).toContain('"$weird var"');
  });
});
