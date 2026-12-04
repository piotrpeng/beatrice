/**
 * FileServiceClient over an in-memory fake stream. Covers handshake, RPC,
 * timeout, channel death, schema mismatch, and split multi-byte UTF-8 frames.
 */

import { describe, expect, it } from 'vitest';

import { FileServiceClient, FileServiceRpcError, type FileServiceStream } from '../src/fileservice/client.js';
import { encodeNdjsonFrame } from '../src/fileservice/codec.js';
import { FILE_SERVICE_BUNDLE_VERSION, FILE_SERVICE_SCHEMA_VERSION } from '../src/fileservice/protocol.js';

interface FakeStream extends FileServiceStream {
  writes: string[];
  emitStdout(chunk: string | Buffer): void;
  emitClose(info?: { code: number | null; signal: string | null }): void;
  emitError(err: Error): void;
  killed: boolean;
}

function makeFakeStream(opts: { bytes?: boolean } = {}): FakeStream {
  const useBytes = opts.bytes !== false;
  const stdout = new Set<(chunk: string) => void>();
  const stdoutBytes = new Set<(chunk: Buffer) => void>();
  const close = new Set<(info: { code: number | null; signal: string | null }) => void>();
  const error = new Set<(err: Error) => void>();

  const stream: FakeStream = {
    writes: [],
    killed: false,
    write(data) {
      stream.writes.push(typeof data === 'string' ? data : data.toString('utf8'));
    },
    onStdout(cb) {
      stdout.add(cb);
      return () => stdout.delete(cb);
    },
    onStderr() {
      return () => {};
    },
    onClose(cb) {
      close.add(cb);
      return () => close.delete(cb);
    },
    onError(cb) {
      error.add(cb);
      return () => error.delete(cb);
    },
    kill() {
      stream.killed = true;
    },
    emitStdout(chunk) {
      if (useBytes) {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        for (const cb of stdoutBytes) cb(buf);
      } else {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        for (const cb of stdout) cb(text);
      }
    },
    emitClose(info = { code: 0, signal: null }) {
      for (const cb of close) cb(info);
    },
    emitError(err) {
      for (const cb of error) cb(err);
    },
  };

  if (useBytes) {
    stream.onStdoutBytes = (cb) => {
      stdoutBytes.add(cb);
      return () => stdoutBytes.delete(cb);
    };
  }

  return stream;
}

function lastRequest(stream: FakeStream): { id: number; method: string; params?: unknown } {
  const raw = stream.writes.at(-1);
  if (!raw) throw new Error('no request written');
  return JSON.parse(raw.trim()) as { id: number; method: string; params?: unknown };
}

const HANDSHAKE_OK = {
  schemaVersion: FILE_SERVICE_SCHEMA_VERSION,
  bundleVersion: FILE_SERVICE_BUNDLE_VERSION,
  pid: 4242,
  platform: 'linux',
  rgAvailable: false,
};

describe('FileServiceClient', () => {
  it('handshake succeeds when schema versions match', async () => {
    const stream = makeFakeStream();
    const client = new FileServiceClient({ stream, requestTimeoutMs: 1000 });
    const pending = client.connect();
    const req = lastRequest(stream);
    expect(req.method).toBe('handshake');
    expect(req.params).toEqual({ clientSchemaVersion: FILE_SERVICE_SCHEMA_VERSION });
    stream.emitStdout(encodeNdjsonFrame({ id: req.id, ok: true, result: HANDSHAKE_OK }));
    await expect(pending).resolves.toEqual(HANDSHAKE_OK);
    expect(client.isDead).toBe(false);
    client.dispose();
  });

  it('request resolves with the matching response result', async () => {
    const stream = makeFakeStream();
    const client = new FileServiceClient({ stream, requestTimeoutMs: 1000 });

    const hs = client.connect();
    stream.emitStdout(encodeNdjsonFrame({ id: lastRequest(stream).id, ok: true, result: HANDSHAKE_OK }));
    await hs;

    const listed = client.request('listDir', { path: '/srv/app' });
    const req = lastRequest(stream);
    expect(req.method).toBe('listDir');
    expect(req.params).toEqual({ path: '/srv/app' });
    const result = {
      path: '/srv/app',
      entries: [{ name: 'a.txt', type: 'file' as const, size: 3, mtime: 1 }],
    };
    stream.emitStdout(encodeNdjsonFrame({ id: req.id, ok: true, result }));
    await expect(listed).resolves.toEqual(result);
    client.dispose();
  });

  it('times out a request that never gets a response', async () => {
    const stream = makeFakeStream();
    const client = new FileServiceClient({ stream, requestTimeoutMs: 30 });
    const hs = client.connect();
    stream.emitStdout(encodeNdjsonFrame({ id: lastRequest(stream).id, ok: true, result: HANDSHAKE_OK }));
    await hs;

    await expect(client.request('stat', { path: '/srv/app/a.txt' })).rejects.toMatchObject({
      name: 'FileServiceRpcError',
      code: 'TIMEOUT',
    });

    // A late response for the timed-out id is ignored, not thrown.
    stream.emitStdout(
      encodeNdjsonFrame({
        id: lastRequest(stream).id,
        ok: true,
        result: { path: '/srv/app/a.txt', type: 'file', size: 0, mtime: 0 },
      }),
    );
    expect(client.isDead).toBe(false);
    client.dispose();
  });

  it('rejects every pending request when the stream closes', async () => {
    const stream = makeFakeStream();
    const client = new FileServiceClient({ stream, requestTimeoutMs: 2000 });
    const hs = client.connect();
    stream.emitStdout(encodeNdjsonFrame({ id: lastRequest(stream).id, ok: true, result: HANDSHAKE_OK }));
    await hs;

    const pending = client.request('readFile', { path: '/srv/app/a.txt' });
    stream.emitClose({ code: 1, signal: null });
    await expect(pending).rejects.toMatchObject({ code: 'CHANNEL_CLOSED' });
    expect(client.isDead).toBe(true);
    await expect(client.request('stat', { path: '/srv/app/a.txt' })).rejects.toMatchObject({
      code: 'CHANNEL_CLOSED',
    });
  });

  it('rejects every pending request when the stream errors', async () => {
    const stream = makeFakeStream();
    const client = new FileServiceClient({ stream, requestTimeoutMs: 2000 });
    const hs = client.connect();
    stream.emitStdout(encodeNdjsonFrame({ id: lastRequest(stream).id, ok: true, result: HANDSHAKE_OK }));
    await hs;

    const pending = client.request('stat', { path: '/srv/app/a.txt' });
    stream.emitError(new Error('socket reset'));
    await expect(pending).rejects.toMatchObject({ code: 'CHANNEL_ERROR' });
    expect(client.isDead).toBe(true);
  });

  it('throws SCHEMA_MISMATCH when the daemon schema does not match', async () => {
    const stream = makeFakeStream();
    const client = new FileServiceClient({ stream, requestTimeoutMs: 1000 });
    const pending = client.connect();
    stream.emitStdout(
      encodeNdjsonFrame({
        id: lastRequest(stream).id,
        ok: true,
        result: { ...HANDSHAKE_OK, schemaVersion: FILE_SERVICE_SCHEMA_VERSION + 1 },
      }),
    );
    await expect(pending).rejects.toBeInstanceOf(FileServiceRpcError);
    await expect(pending).rejects.toMatchObject({ code: 'SCHEMA_MISMATCH' });
    client.dispose();
  });

  it('reassembles multi-byte UTF-8 JSON split across stdout byte chunks', async () => {
    const stream = makeFakeStream({ bytes: true });
    const client = new FileServiceClient({ stream, requestTimeoutMs: 1000 });
    const hs = client.connect();
    stream.emitStdout(encodeNdjsonFrame({ id: lastRequest(stream).id, ok: true, result: HANDSHAKE_OK }));
    await hs;

    const pending = client.request('readFile', { path: '/srv/app/zh.txt' });
    const req = lastRequest(stream);
    const result = {
      path: '/srv/app/zh.txt',
      content: '中文😀内容',
      size: 16,
      mtime: 1,
      truncated: false,
    };
    const wire = Buffer.from(encodeNdjsonFrame({ id: req.id, ok: true, result }), 'utf8');
    const cut = [...wire].findIndex((b, i) => i > 20 && (b & 0xc0) === 0x80);
    expect(cut).toBeGreaterThan(0);
    stream.emitStdout(wire.subarray(0, cut));
    stream.emitStdout(wire.subarray(cut));
    await expect(pending).resolves.toEqual(result);
    client.dispose();
  });

  it('falls back to onStdout when the transport has no byte channel', async () => {
    const stream = makeFakeStream({ bytes: false });
    expect(stream.onStdoutBytes).toBeUndefined();
    const client = new FileServiceClient({ stream, requestTimeoutMs: 1000 });
    const pending = client.connect();
    stream.emitStdout(encodeNdjsonFrame({ id: lastRequest(stream).id, ok: true, result: HANDSHAKE_OK }));
    await expect(pending).resolves.toMatchObject({ schemaVersion: FILE_SERVICE_SCHEMA_VERSION });
    client.dispose();
  });

  it('logs a corrupt JSON line and keeps the stream usable', async () => {
    const warnings: unknown[][] = [];
    const stream = makeFakeStream();
    const client = new FileServiceClient({
      stream,
      requestTimeoutMs: 1000,
      logger: {
        debug() {},
        info() {},
        warn(...args) {
          warnings.push(args);
        },
        error() {},
      },
    });
    const pending = client.connect();
    stream.emitStdout('not-json\n');
    stream.emitStdout(encodeNdjsonFrame({ id: lastRequest(stream).id, ok: true, result: HANDSHAKE_OK }));
    await expect(pending).resolves.toEqual(HANDSHAKE_OK);
    expect(warnings.length).toBeGreaterThan(0);
    client.dispose();
  });
});
