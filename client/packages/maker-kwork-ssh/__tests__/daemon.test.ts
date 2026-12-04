/**
 * Daemon transport tests — real unix socket, no SSH involved. These cover the
 * parts the Server depends on: liveness, error shape, a 0600 socket, and
 * concurrent requests not blocking each other.
 */

import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Daemon, startSshDaemon, type RunningDaemon } from '../src/daemon/server.js';
import { takeLines } from '../src/daemon/protocol.js';
import type { HostEntry } from '../src/hoststore.js';
import type { SshPool } from '../src/ssh2/pool.js';

/**
 * fs_read / fs_write just pass through to remotefs.readFile / writeFile (see
 * those two cases in src/daemon/server.ts). Faking remotefs here — the same
 * trick __tests__/files.test.ts uses — proves that pass-through stays correct
 * without opening a real SSH connection, which dispatching those ops for real
 * would otherwise require.
 */
let readCalls: Array<{ path: string }> = [];
let writeCalls: Array<{ path: string; content: string; opts: unknown }> = [];
/** Budget the daemon handed the SFTP chunk read — the node's envelope, forwarded. */
let chunkBudget: { timeoutMs?: number; signal?: AbortSignal } | undefined;

vi.mock('../src/ssh2/remotefs.js', async () => {
  const actual = await vi.importActual<typeof import('../src/ssh2/remotefs.js')>(
    '../src/ssh2/remotefs.js',
  );
  return {
    ...actual,
    readFile: async (_pool: unknown, _host: HostEntry, p: string) => {
      readCalls.push({ path: p });
      return { path: p, content: 'mock content', size: 12, mtime: 1234, truncated: false };
    },
    readFileChunk: async (
      _pool: unknown,
      _host: HostEntry,
      p: string,
      offset: number,
      _length: number,
      budget?: { timeoutMs?: number; signal?: AbortSignal },
    ) => {
      chunkBudget = budget;
      return { path: p, data: Buffer.alloc(0), eof: true, size: offset, mtime: 1, transport: 'sftp' as const };
    },
    writeFile: async (
      _pool: unknown,
      _host: HostEntry,
      p: string,
      content: string,
      opts?: unknown,
    ) => {
      writeCalls.push({ path: p, content, opts });
      return {
        conflict: false as const,
        path: p,
        bytes: content.length,
        mtime: 5678,
        size: content.length,
      };
    },
  };
});

const HOST: HostEntry = { id: 'web-1', host: '10.0.0.1', port: 22, user: 'deploy', auth: 'key' };

let running: RunningDaemon | null = null;
let tmpDir: string | null = null;

beforeEach(() => {
  readCalls = [];
  writeCalls = [];
  chunkBudget = undefined;
});

afterEach(async () => {
  await running?.close();
  running = null;
  if (tmpDir) await fs.promises.rm(tmpDir, { recursive: true, force: true });
  tmpDir = null;
});

/** `hosts`, when given, seeds `.ssh/hosts.json` so fs_* ops can resolve a saved host. */
async function startDaemon(hosts: HostEntry[] = []): Promise<string> {
  tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bssh-'));
  const socketPath = path.join(tmpDir, 'ssh.sock');
  if (hosts.length > 0) {
    await fs.promises.mkdir(path.join(tmpDir, '.ssh'), { recursive: true });
    await fs.promises.writeFile(path.join(tmpDir, '.ssh', 'hosts.json'), JSON.stringify(hosts));
  }
  running = await startSshDaemon({
    home: tmpDir,
    socketPath,
    version: 'test-1',
    idleExitMs: 0,
  });
  return socketPath;
}

/** Send raw lines, resolve once `expected` replies have come back. */
function roundTrip(socketPath: string, lines: string[], expected = lines.length) {
  return new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
    const socket = net.connect(socketPath);
    const out: Array<Record<string, unknown>> = [];
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const { lines: complete, rest } = takeLines(buffer);
      buffer = rest;
      for (const line of complete) out.push(JSON.parse(line));
      if (out.length >= expected) {
        socket.end();
        resolve(out);
      }
    });
    socket.on('error', reject);
    socket.on('connect', () => {
      for (const line of lines) socket.write(`${line}\n`);
    });
  });
}

describe('ssh helper daemon', () => {
  it('answers ping with its version and pool size', async () => {
    const socketPath = await startDaemon();
    const [res] = await roundTrip(socketPath, [JSON.stringify({ id: 1, op: 'ping' })]);

    expect(res.ok).toBe(true);
    expect(res.data).toEqual({ version: 'test-1', connections: 0 });
  });

  it('creates the socket readable only by its owner', async () => {
    const socketPath = await startDaemon();
    const mode = (await fs.promises.stat(socketPath)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('reports unknown ops and malformed lines without dropping the connection', async () => {
    const socketPath = await startDaemon();
    const replies = await roundTrip(socketPath, [
      'not json at all',
      JSON.stringify({ id: 2, op: 'nope' }),
      JSON.stringify({ id: 3, op: 'ping' }),
    ]);

    expect(replies[0]).toMatchObject({ ok: false, code: 'INVALID_ARGS' });
    expect(replies[1]).toMatchObject({ id: 2, ok: false, code: 'INTERNAL' });
    expect(replies[2]).toMatchObject({ id: 3, ok: true });
  });

  it('answers concurrent requests without serializing them', async () => {
    const socketPath = await startDaemon();
    const batch = Array.from({ length: 10 }, (_, i) =>
      JSON.stringify({ id: i, op: 'ping' }),
    );

    const replies = await roundTrip(socketPath, batch);

    expect(replies).toHaveLength(10);
    expect(replies.every((r) => r.ok === true)).toBe(true);
    expect(new Set(replies.map((r) => r.id)).size).toBe(10);
  });

  it('refuses to unlink a socket another daemon is listening on', async () => {
    const socketPath = await startDaemon();

    await expect(
      startSshDaemon({ home: tmpDir!, socketPath, version: 'test-2', idleExitMs: 0 }),
    ).rejects.toThrow(/already listening/);
  });

  it('replaces a socket file left behind by a crashed daemon', async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bssh-'));
    const socketPath = path.join(tmpDir, 'ssh.sock');
    await fs.promises.writeFile(socketPath, 'stale');

    running = await startSshDaemon({
      home: tmpDir,
      socketPath,
      version: 'test-3',
      idleExitMs: 0,
    });
    const [res] = await roundTrip(socketPath, [JSON.stringify({ id: 1, op: 'ping' })]);

    expect(res).toMatchObject({ ok: true });
  });
});

/**
 * Regression insurance for the fs_read/fs_write pass-through wiring, not a
 * re-test of remotefs's own internals (covered in __tests__/remotefs.test.ts).
 */
describe('fs pass-through (remotefs mocked)', () => {
  it('fs_read round-trips through remotefs.readFile', async () => {
    const socketPath = await startDaemon([HOST]);

    const [res] = await roundTrip(socketPath, [
      JSON.stringify({ id: 1, op: 'fs_read', args: { host: 'web-1', path: '/srv/app/x.conf' } }),
    ]);

    expect(res).toMatchObject({
      ok: true,
      data: { path: '/srv/app/x.conf', content: 'mock content' },
    });
    expect(readCalls).toEqual([{ path: '/srv/app/x.conf' }]);
  });

  it('fs_write round-trips through remotefs.writeFile with no conflict check', async () => {
    const socketPath = await startDaemon([HOST]);

    const [res] = await roundTrip(socketPath, [
      JSON.stringify({
        id: 1,
        op: 'fs_write',
        args: { host: 'web-1', path: '/srv/app/x.conf', content: 'new content' },
      }),
    ]);

    expect(res).toMatchObject({ ok: true, data: { conflict: false, path: '/srv/app/x.conf' } });
    // daemon/server.ts's fs_write case calls writeFile with exactly 4 args (no
    // opts) — an unconditional overwrite, matching a desktop editor save, not
    // the MCP ssh_write tool's read-before-write policy.
    expect(writeCalls).toEqual([
      { path: '/srv/app/x.conf', content: 'new content', opts: undefined },
    ]);
  });
});

/**
 * The orphan-avoidance guarantee: when the requesting socket goes away, every
 * one-shot command still running for it must be cancelled rather than left to
 * finish on the customer's machine. Exercised with an injectable fake pool and
 * an in-memory socket event surface, so no SSH connection (and no AF_UNIX
 * listen, which this Windows box refuses) is involved.
 */
describe('in-flight cancellation on socket close', () => {
  it('cancels an in-flight exec and forwards the envelope timeout_ms when the socket closes', async () => {
    let execSignal: AbortSignal | undefined;
    let execTimeout: number | undefined;
    let aborted = 0;
    const fakePool = {
      exec: (
        _host: HostEntry,
        _command: string,
        opts: { timeoutMs?: number; signal?: AbortSignal } = {},
      ): Promise<never> => {
        execSignal = opts.signal;
        execTimeout = opts.timeoutMs;
        return new Promise<never>((_resolve, reject) => {
          opts.signal?.addEventListener(
            'abort',
            () => {
              aborted += 1;
              reject(new Error('aborted by socket close'));
            },
            { once: true },
          );
        });
      },
      release: () => {},
      closeAll: () => {},
      size: () => 0,
    } as unknown as SshPool;

    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bssh-'));
    await fs.promises.mkdir(path.join(tmpDir, '.ssh'), { recursive: true });
    await fs.promises.writeFile(path.join(tmpDir, '.ssh', 'hosts.json'), JSON.stringify([HOST]));

    const daemon = new Daemon({
      home: tmpDir,
      socketPath: path.join(tmpDir, 'ssh.sock'),
      version: 'test-1',
      idleExitMs: 0,
      pool: fakePool,
    });

    // `onConnection` only touches this much of a socket: `setEncoding`, the
    // data/error/close events, the `destroyed` guard, and `write` for the
    // cancellation error frame.
    const socket = new EventEmitter() as EventEmitter & {
      setEncoding(enc: string): void;
      destroy(): void;
      write(chunk: string): boolean;
      destroyed: boolean;
    };
    socket.setEncoding = () => {};
    socket.destroyed = false;
    socket.write = () => true;
    socket.destroy = () => {
      socket.destroyed = true;
    };
    (daemon as unknown as { onConnection(s: unknown): void }).onConnection(socket);

    socket.emit(
      'data',
      `${JSON.stringify({
        id: 1,
        op: 'exec',
        // Budget rides the request envelope, NOT args — the node sends a new
        // optional top-level `timeout_ms`.
        timeout_ms: 5000,
        args: { host: 'web-1', command: 'find /' },
      })}\n`,
    );
    // Let the daemon dispatch and attach its abort listener before closing.
    await new Promise((resolve) => setImmediate(resolve));

    socket.emit('close');

    await vi.waitFor(() => expect(aborted).toBe(1));
    expect(execTimeout).toBe(5000);
    expect(execSignal?.aborted).toBe(true);
    await daemon.close();
  });

  it('forwards the envelope timeout_ms and the connection abort to an SFTP chunk read', async () => {
    // SFTP ops carry no shell to reset, so their budget reaches the pool as an
    // argument rather than being applied inside a command. Dropping it here was
    // the gap: the request would sit on the channel with no deadline of its own.
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bssh-'));
    await fs.promises.mkdir(path.join(tmpDir, '.ssh'), { recursive: true });
    await fs.promises.writeFile(path.join(tmpDir, '.ssh', 'hosts.json'), JSON.stringify([HOST]));

    const daemon = new Daemon({
      home: tmpDir,
      socketPath: path.join(tmpDir, 'ssh.sock'),
      version: 'test-1',
      idleExitMs: 0,
      pool: { release: () => {}, closeAll: () => {}, size: () => 0 } as unknown as SshPool,
    });

    const socket = new EventEmitter() as EventEmitter & {
      setEncoding(enc: string): void;
      destroy(): void;
      write(chunk: string): boolean;
      destroyed: boolean;
    };
    socket.setEncoding = () => {};
    socket.destroyed = false;
    socket.write = () => true;
    socket.destroy = () => {
      socket.destroyed = true;
    };
    (daemon as unknown as { onConnection(s: unknown): void }).onConnection(socket);

    socket.emit(
      'data',
      `${JSON.stringify({
        id: 1,
        op: 'fs_read_chunk',
        timeout_ms: 60000,
        args: { host: 'web-1', path: '/srv/app/blob.bin', offset: 0, length: 1024 },
      })}\n`,
    );

    await vi.waitFor(() => expect(chunkBudget).toBeDefined());
    expect(chunkBudget?.timeoutMs).toBe(60000);
    // A dropped desktop tab must stop the transfer, not leave it running.
    expect(chunkBudget?.signal?.aborted).toBe(false);
    socket.emit('close');
    expect(chunkBudget?.signal?.aborted).toBe(true);
    await daemon.close();
  });
});
