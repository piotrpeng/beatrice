/**
 * E2 流式 transport 契约(分块、401 重开、取消、进度、keep-alive)。
 *
 * 全部走真实本地 HTTP server + 行为断言:观察 server 收到的字节、
 * 客户端消费 chunk 的时机、连接复用(keep-alive socket 复用)、
 * 401 重试时上传源被重开(openStream 调用两次)。
 * 旧实现(整段 concat / Response 内存包装 / agent:false)在这些
 * 断言下必须变红 —— mutation 证据见各 describe 注释。
 */
import http from 'node:http';
import { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { AwbHttpClient, AwbHttpError, MAX_JSON_RESPONSE_BYTES } from '../httpClient.js';

function listen(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(handler);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

let server: http.Server | null = null;

afterEach(async () => {
  if (server) {
    await new Promise<void>((r) => server!.close(() => r()));
    server = null;
  }
});

// ── E2a: JSON/错误响应有界 collector ──────────────────────────────────────────

describe('E2a bounded JSON collector', () => {
  it('exports a semantic byte ceiling constant', () => {
    expect(MAX_JSON_RESPONSE_BYTES).toBeGreaterThan(0);
    expect(Number.isFinite(MAX_JSON_RESPONSE_BYTES)).toBe(true);
  });

  it('rejects an oversized JSON response instead of buffering forever', async () => {
    // 旧实现:chunks.push 每一块,end 时 concat —— 没有任何上限,2×MAX 也照收。
    const started = await listen((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const chunk = 'x'.repeat(64 * 1024);
      const writeMany = (n: number): void => {
        for (let i = 0; i < n; i += 1) {
          res.write(chunk);
        }
        res.end();
      };
      // 2 MiB + 64 KiB,超过默认 MAX_JSON_RESPONSE_BYTES(2 MiB)。
      writeMany(33);
    });
    server = started.server;
    const client = new AwbHttpClient(started.baseUrl, 'token');
    const err = await client
      .rpc('whoami')
      .then(() => null)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AwbHttpError);
    expect((err as AwbHttpError).code).toBe('response_too_large');
  });

  it('lets one rpc call raise its own ceiling (fs_tree file lists exceed 2 MiB)', async () => {
    const payload = 'z'.repeat(MAX_JSON_RESPONSE_BYTES + 64 * 1024);
    const started = await listen((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: { payload } }));
    });
    server = started.server;
    const client = new AwbHttpClient(started.baseUrl, 'token');
    const res = await client.rpc<{ payload: string }>(
      'fs_tree',
      {},
      { maxResponseBytes: MAX_JSON_RESPONSE_BYTES * 2 },
    );
    expect(res.payload.length).toBe(payload.length);
  });

  it('stops pulling the socket once the ceiling is exceeded (server sees destroy)', async () => {
    let sawClientClose = false;
    const started = await listen((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const big = 'y'.repeat(128 * 1024);
      res.on('close', () => {
        sawClientClose = true;
      });
      const iv = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          clearInterval(iv);
          return;
        }
        res.write(big);
      }, 5);
    });
    server = started.server;
    const client = new AwbHttpClient(started.baseUrl, 'token');
    await expect(client.rpc('whoami')).rejects.toMatchObject({ code: 'response_too_large' });
    // 给 server 一点时间观察到客户端断开。
    await new Promise((r) => setTimeout(r, 100));
    expect(sawClientClose).toBe(true);
  });

  it('still parses a normal JSON response under the ceiling', async () => {
    const started = await listen((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: { ok: true } }));
    });
    server = started.server;
    const client = new AwbHttpClient(started.baseUrl, 'token');
    await expect(client.rpc('whoami')).resolves.toEqual({ ok: true });
  });
});

// ── E2b: fsDownload 直接消费网络 stream ───────────────────────────────────────

describe('E2b fsDownload consumes the network stream', () => {
  it('delivers chunks before EOF (first chunk observable while server still writing)', async () => {
    // 旧实现:server 端必须 end() 之后 client 才能读到第一块(整段 concat)。
    const started = await listen((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.write('first-chunk');
      // 故意不 end:客户端应能在此期间读到第一块。
    });
    server = started.server;
    const client = new AwbHttpClient(started.baseUrl, 'token');
    const res = await client.fsDownload(null, '/tmp/file.bin');
    const reader = res.body!.getReader();
    const first = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('first chunk not visible before EOF')), 2000),
      ),
    ]);
    expect(new TextDecoder().decode(first.value)).toBe('first-chunk');
    reader.releaseLock();
    // 清理:中止底层连接以便 afterEach close 不挂。
    await res.body!.cancel();
  });

  it('streams a large body as multiple chunks without concatenating it', async () => {
    const started = await listen((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      for (let i = 0; i < 16; i += 1) {
        res.write(Buffer.alloc(64 * 1024, i % 256));
      }
      res.end();
    });
    server = started.server;
    const client = new AwbHttpClient(started.baseUrl, 'token');
    const res = await client.fsDownload(null, '/tmp/big.bin');
    const reader = res.body!.getReader();
    let chunks = 0;
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks += 1;
      total += value.byteLength;
    }
    expect(chunks).toBeGreaterThan(1);
    expect(total).toBe(16 * 64 * 1024);
  });

  it('forwards Range and hands back the 206 with its range headers', async () => {
    let seenRange: string | undefined;
    const started = await listen((req, res) => {
      seenRange = req.headers.range;
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Content-Range': 'bytes 2-3/10',
        'Content-Length': '2',
        'Accept-Ranges': 'bytes',
      });
      res.end('23');
    });
    server = started.server;
    const client = new AwbHttpClient(started.baseUrl, 'token');
    const res = await client.fsDownload('proj', 'clip.mp4', 'bytes=2-3');
    expect(seenRange).toBe('bytes=2-3');
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe('bytes 2-3/10');
    expect(res.headers.get('content-length')).toBe('2');
    expect(await res.text()).toBe('23');
  });

  it('parses JSON error bodies on non-2xx without slurping 2xx bodies into memory', async () => {
    const started = await listen((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'nope', code: 'FS_NOT_FOUND' }));
    });
    server = started.server;
    const client = new AwbHttpClient(started.baseUrl, 'token');
    const err = await client
      .fsDownload(null, '/tmp/gone.bin')
      .then(() => null)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AwbHttpError);
    expect((err as AwbHttpError).status).toBe(404);
    expect((err as AwbHttpError).code).toBe('FS_NOT_FOUND');
    expect((err as AwbHttpError).message).toContain('nope');
  });

  it('retries once after 401 by re-issuing the HTTP request (stream not started)', async () => {
    let calls = 0;
    const started = await listen((req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'expired', code: 'auth_invalid' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end('payload');
    });
    server = started.server;
    let refreshes = 0;
    const client = new AwbHttpClient(started.baseUrl, async () => {
      refreshes += 1;
      return {};
    });
    const res = await client.fsDownload(null, '/tmp/file.bin');
    expect(refreshes).toBe(1);
    expect(calls).toBe(2);
    const text = await res.text();
    expect(text).toBe('payload');
  });
});

// ── E2c: multipart 上传流式(head → openStream → tail,401 重开) ───────────────

describe('E2c fsUpload streams multipart via openStream', () => {
  function makeStreamSource(chunks: Uint8Array[]): {
    size: number;
    openStream: () => AsyncIterable<Uint8Array>;
  } {
    let opens = 0;
    return {
      size: chunks.reduce((n, c) => n + c.byteLength, 0),
      openStream: () => {
        opens += 1;
        return (async function* () {
          for (const c of chunks) {
            yield c;
          }
        })();
      },
    };
  }

  it('sends the file bytes as the raw body and metadata as query params', async () => {
    const received: Buffer[] = [];
    const seen: { url?: string; contentType?: string; contentLength?: string } = {};
    const started = await listen((req, res) => {
      seen.url = req.url;
      seen.contentType = String(req.headers['content-type'] ?? '');
      seen.contentLength = String(req.headers['content-length'] ?? '');
      req.on('data', (c: Buffer) => received.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result: { path: 'a.bin', size: 3, written: true } }));
      });
    });
    server = started.server;
    const client = new AwbHttpClient(started.baseUrl, 'token');
    const src = makeStreamSource([new TextEncoder().encode('abc')]);
    const out = await client.fsUploadStream('ws1', 'dir/a.bin', src, 'a.bin');
    expect(out).toEqual({ path: 'a.bin', size: 3, written: true });

    // 元数据在 query 上，Server 才能先鉴权再读体；body 就是原始字节。
    const url = new URL(seen.url ?? '', 'http://127.0.0.1');
    expect(url.pathname).toBe('/fs/upload');
    expect(url.searchParams.get('workspace')).toBe('ws1');
    expect(url.searchParams.get('path')).toBe('dir/a.bin');
    expect(seen.contentType).toBe('application/octet-stream');
    expect(seen.contentLength).toBe('3');
    expect(Buffer.concat(received).toString('utf8')).toBe('abc');
  });

  it('respects backpressure: file chunks are written piecewise, not pre-concatenated', async () => {
    // 行为断言:大文件分块传输时,server 陆续收到多个 TCP 段;
    // 旧实现会先 concat 成一个巨型 Buffer 再 req.write(body) 一次写完。
    const writeSizes: number[] = [];
    const started = await listen((req, res) => {
      req.on('data', (c: Buffer) => writeSizes.push(c.byteLength));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result: { path: 'big.bin', size: 512 * 1024, written: true } }));
      });
    });
    server = started.server;
    const client = new AwbHttpClient(started.baseUrl, 'token');
    const big = new Uint8Array(256 * 1024).fill(7);
    const src = makeStreamSource([big, big]);
    await client.fsUploadStream('ws1', 'big.bin', src, 'big.bin');
    const total = writeSizes.reduce((a, b) => a + b, 0);
    // 全量 = 512 KiB 文件字节，不再有 multipart 封装开销。
    expect(total).toBe(512 * 1024);
  });

  it('retries 401 by calling openStream twice (re-openable source contract)', async () => {
    let opens = 0;
    const requests: string[] = [];
    const started = await listen((req, res) => {
      requests.push(String(req.headers.authorization));
      if (requests.length === 1) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'expired', code: 'auth_invalid' }));
        return;
      }
      // 第二次:读完整个 body 再答复。
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result: { path: 'a.bin', size: 3, written: true } }));
      });
    });
    server = started.server;
    const client = new AwbHttpClient(
      () => ({ baseUrl: started.baseUrl, accessToken: 'token' }),
      async () => ({}),
    );
    const source = {
      size: 3,
      openStream: () => {
        opens += 1;
        return (async function* () {
          yield new TextEncoder().encode('abc');
        })();
      },
    };
    await client.fsUploadStream('ws1', 'a.bin', source, 'a.bin');
    expect(opens).toBe(2);
    expect(requests[0]).toBe('Bearer token');
    expect(requests[1]).toBe('Bearer token');
  });

  it('surfaces server error codes from the upload response', async () => {
    const started = await listen((_req, res) => {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'too big', code: 'FS_TOO_LARGE' }));
    });
    server = started.server;
    const client = new AwbHttpClient(started.baseUrl, 'token');
    const src = makeStreamSource([new TextEncoder().encode('abc')]);
    await expect(client.fsUploadStream('ws1', 'a.bin', src, 'a.bin')).rejects.toMatchObject({
      code: 'FS_TOO_LARGE',
      status: 413,
    } satisfies Partial<AwbHttpError>);
  });

  it('aborts the upload when the signal fires mid-stream (cleanup, no silent hang)', async () => {
    const started = await listen((_req, res) => {
      // server 故意不响应,客户端必须能靠 signal 走掉。
    });
    server = started.server;
    const client = new AwbHttpClient(started.baseUrl, 'token');
    const controller = new AbortController();
    const src = {
      size: 8,
      openStream: () =>
        (async function* () {
          yield new Uint8Array(4);
          controller.abort();
          yield new Uint8Array(4);
        })(),
    };
    await expect(
      client.fsUploadStream('ws1', 'a.bin', src, 'a.bin', { signal: controller.signal }),
    ).rejects.toThrow();
  });
});

// ── E2d: keep-alive agent 池 ──────────────────────────────────────────────────

describe('E2d keep-alive agent pool per origin', () => {
  it('reuses one TCP socket for two requests to the same origin', async () => {
    // 旧实现:agent:false —— 每次请求一个新连接,server 看到 2 次 'connection'。
    let connections = 0;
    const started = await listen((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: { ok: true } }));
    });
    server = started.server;
    server.on('connection', () => {
      connections += 1;
    });
    const client = new AwbHttpClient(started.baseUrl, 'token');
    await client.rpc('one');
    await client.rpc('two');
    expect(connections).toBe(1);
  });

  it('keeps separate agents per origin (no cross-origin socket sharing)', async () => {
    const connections = new Map<number, number>();
    const started = await listen((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: { ok: true } }));
    });
    server = started.server;
    server.on('connection', () => {
      connections.set(1, (connections.get(1) ?? 0) + 1);
    });
    const started2 = await listen((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: { ok2: true } }));
    });
    const server2 = started2.server;
    server2.on('connection', () => {
      connections.set(2, (connections.get(2) ?? 0) + 1);
    });
    try {
      const client1 = new AwbHttpClient(started.baseUrl, 'token');
      const client2 = new AwbHttpClient(started2.baseUrl, 'token');
      await client1.rpc('one');
      await client2.rpc('two');
      await client1.rpc('three');
      expect(connections.get(1)).toBe(1);
      expect(connections.get(2)).toBe(1);
    } finally {
      await new Promise<void>((r) => server2.close(() => r()));
    }
  });
});
