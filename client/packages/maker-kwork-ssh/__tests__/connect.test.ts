/**
 * Connection-level guarantees the pool depends on: every ssh2 connect carries a
 * keepalive so a silently dropped path is noticed, and the fields existing
 * callers rely on (`readyTimeout`) are still sent.
 *
 * `ssh2` is mocked so no socket is ever opened; the fake captures the config
 * `openClient` passes to `client.connect(...)`.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { writeKnownHost, type HostEntry } from '../src/hoststore.js';

const ssh2Capture = vi.hoisted(() => ({
  connectOptions: null as Record<string, unknown> | null,
  presentedKey: null as Buffer | null,
}));

vi.mock('ssh2', () => {
  /** Minimal Client stand-in: chainable `on`, captures `connect`, fires `ready`. */
  class FakeClient {
    private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    on(event: string, fn: (...args: unknown[]) => void): this {
      const list = this.listeners.get(event) ?? [];
      list.push(fn);
      this.listeners.set(event, list);
      return this;
    }
    emit(event: string, ...args: unknown[]): boolean {
      for (const fn of this.listeners.get(event) ?? []) fn(...args);
      return true;
    }
    connect(opts: Record<string, unknown>): this {
      ssh2Capture.connectOptions = opts;
      queueMicrotask(() => {
        const verify = opts.hostVerifier as (key: Buffer) => boolean;
        if (ssh2Capture.presentedKey && !verify(ssh2Capture.presentedKey)) {
          this.emit('error', new Error('Host denied (verification failed)'));
        } else {
          this.emit('ready');
        }
      });
      return this;
    }
    end(): void {}
  }
  return { Client: FakeClient };
});

import { EventEmitter } from 'node:events';

import {
  KEEPALIVE_COUNT_MAX,
  KEEPALIVE_INTERVAL_MS,
  makeHostVerifier,
  openClient,
  runExec,
  withPosixShell,
} from '../src/ssh2/connect.js';
import type { Client } from 'ssh2';

const HOST: HostEntry = { id: 'web-1', host: '10.0.0.1', port: 22, user: 'deploy', auth: 'key' };
const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bssh-hostkey-'));

describe('openClient', () => {
  it('sends keepalive parameters alongside the existing connect fields', async () => {
    await openClient({ host: HOST, home: '/home/op', secret: 'PRIVATE KEY' });

    const opts = ssh2Capture.connectOptions;
    expect(opts).not.toBeNull();
    expect(opts).toMatchObject({
      host: '10.0.0.1',
      port: 22,
      username: 'deploy',
      keepaliveInterval: KEEPALIVE_INTERVAL_MS,
      keepaliveCountMax: KEEPALIVE_COUNT_MAX,
    });
    // The pre-existing timeout behavior must be untouched.
    expect(opts?.readyTimeout).toBe(20_000);
    expect(KEEPALIVE_INTERVAL_MS).toBe(15_000);
    expect(KEEPALIVE_COUNT_MAX).toBe(3);
  });

  it('honors a caller-supplied connect timeout without changing keepalive', async () => {
    await openClient({ host: HOST, home: '/home/op', secret: 'PRIVATE KEY', connectTimeoutMs: 5000 });

    expect(ssh2Capture.connectOptions).toMatchObject({
      readyTimeout: 5000,
      keepaliveInterval: KEEPALIVE_INTERVAL_MS,
      keepaliveCountMax: KEEPALIVE_COUNT_MAX,
    });
  });

  it('reports the host key change through the rejected connection and preserves the pinned key', async () => {
    const home = tmpHome();
    const key = Buffer.from('expected host key');
    makeHostVerifier(home, HOST.host, HOST.port)(key);
    ssh2Capture.presentedKey = Buffer.from('changed host key');
    try {
      await expect(openClient({ host: HOST, home, secret: 'PRIVATE KEY' })).rejects.toMatchObject({
        code: 'HOST_KEY_UNVERIFIED',
      });
      ssh2Capture.presentedKey = key;
      await expect(openClient({ host: HOST, home, secret: 'PRIVATE KEY' })).resolves.toBeDefined();
    } finally {
      ssh2Capture.presentedKey = null;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('withPosixShell', () => {
  it('prefixes the script with a POSIX-shell invocation', () => {
    expect(withPosixShell('cd /srv 2>/dev/null || exit 66')).toBe(
      "sh -c 'cd /srv 2>/dev/null || exit 66'",
    );
  });

  it("escapes embedded single quotes so the script survives the outer parse", () => {
    // `'a'\''b'` is how a POSIX shell carries a literal quote inside single
    // quotes; the wrapped form must still decode back to the exact script.
    const script = "grep --exclude-dir='.git' -e 'x' .";
    expect(withPosixShell(script)).toBe(
      "sh -c 'grep --exclude-dir='\\''.git'\\'' -e '\\''x'\\'' .'",
    );
  });

  it('leaves a script without quotes untouched apart from the wrap', () => {
    expect(withPosixShell("KWORK_FS_PIDFILE=/h/fs.pid node /h/file-service.mjs")).toContain(
      "sh -c 'KWORK_FS_PIDFILE=/h/fs.pid node /h/file-service.mjs'",
    );
  });
});

describe('makeHostVerifier', () => {
  const keyA = Buffer.from('host-key-A');
  const keyB = Buffer.from('host-key-B');

  it('pins each port of one IP separately', () => {
    const home = tmpHome();
    expect(makeHostVerifier(home, '10.0.0.1', 22)(keyA)).toBe(true);
    expect(makeHostVerifier(home, '10.0.0.1', 2222)(keyB)).toBe(true);
    // Both pins hold on reconnect, and a swapped key is still refused.
    expect(makeHostVerifier(home, '10.0.0.1', 22)(keyA)).toBe(true);
    expect(makeHostVerifier(home, '10.0.0.1', 2222)(keyB)).toBe(true);
    expect(() => makeHostVerifier(home, '10.0.0.1', 2222)(keyA)).toThrow(/changed/);
  });

  it('keeps honoring pins written by older builds for port 22', () => {
    // Older builds pinned every port under the bare host (and host:22); the
    // bare key alone must still be enough for port 22.
    const legacyOnly = tmpHome();
    const fp = createHash('sha256').update(keyA).digest('base64');
    writeKnownHost(legacyOnly, '10.0.0.1', fp);

    expect(makeHostVerifier(legacyOnly, '10.0.0.1', 22)(keyA)).toBe(true);
    expect(() => makeHostVerifier(legacyOnly, '10.0.0.1', 22)(keyB)).toThrow(/changed/);
    // A non-22 port never inherits the port-22 / bare pin.
    expect(makeHostVerifier(legacyOnly, '10.0.0.1', 2222)(keyB)).toBe(true);
  });

  it('passes the configured port to the verifier', async () => {
    const home = tmpHome();
    writeKnownHost(home, '10.0.0.1', 'pinned-for-22');
    await openClient({ host: { ...HOST, port: 2222 }, home, secret: 'PRIVATE KEY' });
    const verify = ssh2Capture.connectOptions?.hostVerifier as (key: Buffer) => boolean;
    expect(verify(keyB)).toBe(true);
  });
});

describe('runExec', () => {
  /** Minimal exec channel: an EventEmitter with a `stderr` sub-emitter. */
  class FakeExecStream extends EventEmitter {
    readonly stderr = new EventEmitter();
    signal(): void {}
    close(): void {}
    end(): void {}
    write(): void {}
  }

  function fakeExecClient(stream: FakeExecStream): Client {
    return {
      exec: (_command: string, _opts: unknown, cb: (err: Error | undefined, stream: FakeExecStream) => void) => {
        queueMicrotask(() => cb(undefined, stream));
      },
    } as unknown as Client;
  }

  it('caps CJK stdout by byte size, not character count', async () => {
    // '中' is 3 UTF-8 bytes but 1 UTF-16 code unit. A 300000-byte budget
    // (100000 '中' characters) against 200K characters of input is under
    // budget by character count but well over it by bytes — a char-count
    // comparison would never truncate this.
    const big = '中'.repeat(200 * 1024);
    const stream = new FakeExecStream();
    const client = fakeExecClient(stream);

    const resultPromise = runExec(client, 'echo big', { maxOutputBytes: 300_000 });
    queueMicrotask(() => {
      stream.emit('data', Buffer.from(big, 'utf8'));
      stream.emit('close', 0);
    });
    const result = await resultPromise;

    expect(result.stdout).toBe('中'.repeat(100_000));
    expect(Buffer.byteLength(result.stdout, 'utf8')).toBe(300_000);
    expect(result.truncated).toBe(true);
  });

  it('keeps truncated=true once set, even after the byte budget stops advancing', async () => {
    const stream = new FakeExecStream();
    const client = fakeExecClient(stream);

    const resultPromise = runExec(client, 'echo big', { maxOutputBytes: 10 });
    queueMicrotask(() => {
      // First chunk already exceeds the 10-byte budget; a later chunk full
      // of short (low code-unit-count) characters must not un-truncate it.
      stream.emit('data', Buffer.from('0123456789extra', 'utf8'));
      stream.emit('data', Buffer.from('more', 'utf8'));
      stream.emit('close', 0);
    });
    const result = await resultPromise;

    expect(result.truncated).toBe(true);
    expect(result.stdout).toBe('0123456789');
  });

  it('does not corrupt a complete character when the budget cuts off mid-sequence', async () => {
    // '中' is 3 UTF-8 bytes (E4 B8 AD). A byte budget of 4 lands one byte
    // into the second character; the decoder must still hand back the first
    // character intact via StringDecoder rather than garbling both by
    // slicing the raw buffer at a byte offset that ignores UTF-8 boundaries.
    const stream = new FakeExecStream();
    const client = fakeExecClient(stream);

    const resultPromise = runExec(client, 'echo x', { maxOutputBytes: 4 });
    queueMicrotask(() => {
      stream.emit('data', Buffer.from('中中', 'utf8'));
      stream.emit('close', 0);
    });
    const result = await resultPromise;

    expect(result.stdout.startsWith('中')).toBe(true);
    expect(result.truncated).toBe(true);
  });
});
