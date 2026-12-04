/**
 * Terminal transport. The part worth a test is lifetime: a remote pty that
 * outlives its terminal tab keeps running on the customer's machine.
 */

import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';

import type { Client } from 'ssh2';

import { SshPool } from '../src/ssh2/pool.js';
import { openShell } from '../src/ssh2/shell.js';
import type { HostEntry } from '../src/hoststore.js';

const HOST: HostEntry = { id: 'web-1', host: '10.0.0.1', port: 22, user: 'deploy', auth: 'key' };

interface FakeStream extends EventEmitter {
  written: string[];
  windows: Array<[number, number]>;
  ended: boolean;
  destroyed: boolean;
}

function makeStream(): FakeStream {
  const stream = new EventEmitter() as FakeStream;
  stream.written = [];
  stream.windows = [];
  stream.ended = false;
  stream.destroyed = false;
  (stream as unknown as Record<string, unknown>).write = (data: string) => {
    stream.written.push(data);
    return true;
  };
  (stream as unknown as Record<string, unknown>).setWindow = (rows: number, cols: number) => {
    stream.windows.push([cols, rows]);
  };
  (stream as unknown as Record<string, unknown>).end = () => {
    stream.ended = true;
  };
  (stream as unknown as Record<string, unknown>).destroy = () => {
    stream.destroyed = true;
  };
  return stream;
}

function poolWith(
  stream: FakeStream,
  shellOpts: { captured?: Record<string, unknown>; noExec?: boolean } = {},
) {
  return new SshPool({
    home: '/home/op',
    connect: async () => {
      const client = new EventEmitter() as EventEmitter & Record<string, unknown>;
      client.end = () => client.emit('close');
      client.exec = (
        command: string,
        opts: Record<string, unknown>,
        cb: (e: Error | null, s: unknown) => void,
      ) => {
        if (shellOpts.noExec) {
          cb(new Error('exec disabled'), null);
          return;
        }
        if (shellOpts.captured) {
          Object.assign(shellOpts.captured, opts.pty as Record<string, unknown>, { command });
        }
        cb(null, stream);
      };
      client.shell = (opts: Record<string, unknown>, cb: (e: null, s: unknown) => void) => {
        if (shellOpts.captured) Object.assign(shellOpts.captured, opts);
        cb(null, stream);
      };
      return client as unknown as Client;
    },
  });
}

describe('openShell', () => {
  it('passes the requested terminal size through to the pty', async () => {
    const stream = makeStream();
    const captured: Record<string, unknown> = {};
    const pool = poolWith(stream, { captured });

    await openShell(pool, HOST, { cols: 120, rows: 40 }, { onData: () => {}, onExit: () => {} });

    expect(captured).toMatchObject({ cols: 120, rows: 40, term: 'xterm-256color' });
    pool.closeAll();
  });

  it('lands in the session directory without echoing a cd into the pty', async () => {
    const stream = makeStream();
    const captured: Record<string, unknown> = {};
    const pool = poolWith(stream, { captured });

    await openShell(pool, HOST, { cwd: "/srv/my app" }, { onData: () => {}, onExit: () => {} });

    // Wrapped in `sh -c` so a tcsh/csh account shell cannot reparse the
    // `${SHELL:-/bin/bash}` default (it dies with `Bad : modifier in $ '-'`).
    expect(captured.command).toBe(
      `sh -c 'cd '\\''/srv/my app'\\'' 2>/dev/null; exec "\${SHELL:-/bin/bash}" -l'`,
    );
    expect(stream.written).toEqual([]);
    pool.closeAll();
  });

  it('starts the account shell with `-l` alone, never an `-il` cluster', async () => {
    const stream = makeStream();
    const captured: Record<string, unknown> = {};
    const pool = poolWith(stream, { captured });

    await openShell(pool, HOST, {}, { onData: () => {}, onExit: () => {} });

    // `-il` is a single argv token and the csh family rejects it outright
    // (`Unknown option: '-l'`), which closed a tcsh account's terminal the
    // moment it opened. The pty is what makes the shell interactive, so no
    // `-i` belongs here at all — and `-l` alone is a real login shell for
    // every shell apt to be someone's login shell, csh family included.
    expect(captured.command).toBe(`sh -c 'exec "\${SHELL:-/bin/bash}" -l'`);
    expect(String(captured.command)).not.toContain('-i');
    pool.closeAll();
  });

  it('falls back to a shell request (typing the cd) when exec is refused', async () => {
    const stream = makeStream();
    const pool = poolWith(stream, { noExec: true });

    await openShell(pool, HOST, { cwd: '/srv/app' }, { onData: () => {}, onExit: () => {} });

    expect(stream.written).toEqual(["cd '/srv/app'\n"]);
    pool.closeAll();
  });

  it('streams output and reports exit', async () => {
    const stream = makeStream();
    const pool = poolWith(stream);
    const chunks: string[] = [];
    const exits: Array<number | null> = [];

    await openShell(
      pool,
      HOST,
      {},
      { onData: (c) => chunks.push(c.toString('utf8')), onExit: (code) => exits.push(code) },
    );
    stream.emit('data', Buffer.from('hello'));
    stream.emit('close', 0);

    expect(chunks).toEqual(['hello']);
    expect(exits).toEqual([0]);
    pool.closeAll();
  });

  it('forwards resize to the remote window', async () => {
    const stream = makeStream();
    const pool = poolWith(stream);

    const shell = await openShell(pool, HOST, {}, { onData: () => {}, onExit: () => {} });
    shell.resize(100, 30);

    expect(stream.windows).toEqual([[100, 30]]);
    pool.closeAll();
  });

  it('close destroys the remote channel so a running command dies', async () => {
    const stream = makeStream();
    const pool = poolWith(stream);

    const shell = await openShell(pool, HOST, {}, { onData: () => {}, onExit: () => {} });
    shell.close();

    expect(stream.destroyed).toBe(true);
    expect(stream.ended).toBe(false);
    pool.closeAll();
  });

  it('holds the pooled connection for the shell\'s whole life', async () => {
    const stream = makeStream();
    const pool = poolWith(stream);
    let clock = 0;
    const idlePool = new SshPool({
      home: '/home/op',
      now: () => clock,
      connect: async () => {
        const client = new EventEmitter() as EventEmitter & Record<string, unknown>;
        client.end = () => client.emit('close');
        client.exec = (_c: string, _o: unknown, cb: (e: null, s: unknown) => void) =>
          cb(null, stream);
        return client as unknown as Client;
      },
    });

    await openShell(idlePool, HOST, {}, { onData: () => {}, onExit: () => {} });
    clock += 60 * 60_000;
    (idlePool as unknown as { reapIdle(): void }).reapIdle();

    // Still one connection: the reaper must not cut a live terminal loose.
    expect(idlePool.size()).toBe(1);
    idlePool.closeAll();
    pool.closeAll();
  });

  it('surfaces a failed shell request instead of hanging', async () => {
    const pool = new SshPool({
      home: '/home/op',
      connect: async () => {
        const client = new EventEmitter() as EventEmitter & Record<string, unknown>;
        client.end = () => client.emit('close');
        client.exec = (_c: string, _o: unknown, cb: (e: Error) => void) =>
          cb(new Error('exec disabled'));
        client.shell = (_o: unknown, cb: (e: Error) => void) => cb(new Error('no pty'));
        return client as unknown as Client;
      },
    });

    await expect(
      openShell(pool, HOST, {}, { onData: () => {}, onExit: () => {} }),
    ).rejects.toThrow(/no pty/);
    pool.closeAll();
  });
});
