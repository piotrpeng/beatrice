/**
 * Minimal AWB HTTP client for desktop main.
 *
 * Uses Node http/https (not Electron/undici global fetch) so loopback
 * `http://127.0.0.1:8788` is never mangled by system-proxy / env proxy paths.
 * Bare `fetch` previously returned a 200 body with `result: null`, which then
 * NPE'd at `res.entries` and made `@` file scan empty.
 *
 * 传输纪律(性能优化 E2):
 * - JSON/错误响应走 **有界** collector(`MAX_JSON_RESPONSE_BYTES`),超限立即断开;
 * - 文件/大响应由 `fsDownload` 直接暴露网络 stream,客户端边收边消费,
 *   不再有「整段 body → new Response 内存切片」;
 * - 文件上传走 `fsUploadStream`:openStream() 逐块写成原始 body,元数据走 query,
 *   尊重 backpressure;401 重试时**重新 openStream**,绝不 Buffer.concat 全量拼接;
 * - 连接按 origin 复用(keep-alive agent 池),`destroyHttpAgents()` 在 app quit
 *   时销毁全部 agent,不留挂着的 socket。
 */

import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';

import { noteAwbReachable, noteAwbRequestError } from './reachability.js';

export class AwbHttpError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(message: string, code = 'awb_error', status = 0) {
    super(message);
    this.name = 'AwbHttpError';
    this.code = code;
    this.status = status;
  }
}

type JsonObject = Record<string, unknown>;

interface NodeRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer | Uint8Array | null;
  signal?: AbortSignal;
  /**
   * 有界响应 collector 的上限(字节)。默认 `MAX_JSON_RESPONSE_BYTES`;
   * 需要大响应的调用方显式传更大的值——没有显式上界就不该读响应。
   */
  maxResponseBytes?: number;
}

interface NodeJsonResponse<T> {
  status: number;
  headers: http.IncomingHttpHeaders;
  json: T | null;
  rawText: string;
}

interface AwbEndpoint {
  baseUrl: string;
  accessToken: string;
}

type AwbEndpointProvider = () => AwbEndpoint;
type AwbRefresh = () => Promise<unknown>;

/**
 * Ceiling applied to every `rpc()` call that does not ask for its own budget.
 * Heavy RPCs (`ssh_fs_tree` / `fs_grep`) pass a larger node-aware value;
 * everything else just needs to stop spinning forever.
 */
export const DEFAULT_RPC_TIMEOUT_MS = 600_000;

/**
 * JSON/错误响应 collector 的默认上界。RPC 响应是控制面载荷,几 MiB 已是异常;
 * 超限立即断开而不是无界攒内存。大载荷(文件/归档)不走 collector,走 stream。
 */
export const MAX_JSON_RESPONSE_BYTES = 2 * 1024 * 1024;

export interface AwbJsonRequestOptions {
  method?: string;
  authenticated?: boolean;
  body?: Record<string, unknown>;
  timeoutMs?: number;
}

// ── E2d: per-origin keep-alive agent pool ─────────────────────────────────────

/**
 * 按 origin 复用的 keep-alive agent 池。`agent: false`(旧实现)让每条 AWB RPC
 * 与大文件传输都重做 TCP/TLS 握手,活跃会话每分钟产生几十到上百条短命连接;
 * 池化后同 origin 的请求复用 socket。app quit 时 `destroyHttpAgents()` 统一销毁。
 */
const AWB_KEEPALIVE_MAX_SOCKETS = 64;
const httpAgents = new Map<string, http.Agent>();
const httpsAgents = new Map<string, https.Agent>();

function agentPoolKey(u: URL): string {
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  return `${u.protocol}//${u.hostname}:${port}`;
}

function agentFor(u: URL): http.Agent | https.Agent {
  const key = agentPoolKey(u);
  if (u.protocol === 'https:') {
    let agent = httpsAgents.get(key);
    if (!agent) {
      agent = new https.Agent({ keepAlive: true, maxSockets: AWB_KEEPALIVE_MAX_SOCKETS });
      httpsAgents.set(key, agent);
    }
    return agent;
  }
  let agent = httpAgents.get(key);
  if (!agent) {
    agent = new http.Agent({ keepAlive: true, maxSockets: AWB_KEEPALIVE_MAX_SOCKETS });
    httpAgents.set(key, agent);
  }
  return agent;
}

/** Destroy every pooled keep-alive agent (app quit). Idempotent. */
export function destroyHttpAgents(): void {
  for (const agent of httpAgents.values()) agent.destroy();
  httpAgents.clear();
  for (const agent of httpsAgents.values()) agent.destroy();
  httpsAgents.clear();
}

function joinUrl(base: string, path: string): string {
  const b = base.replace(/\/+$/, '');
  const p = path.startsWith('/') ? path : `/${path}`;
  return `${b}${p}`;
}

/**
 * One line of AWB streaming contract: an upload body that can be **re-opened**.
 *
 * Multipart 上传在 401 换票后必须重发,而文件体不能在重试边界重拼成完整 Buffer。
 * 源方(folderZip / 附件 staging / 后续的流式 ZIP 打包)只需实现:
 *   - `size`: body 总字节数(Content-Length 与上限校验用,不发网络);
 *   - `openStream()`: 返回一个全新的异步 chunk 迭代器;可多次调用,
 *     每次从文件/流的当前位置重新开始。401 重试 = 第二次 `openStream()`。
 *
 * 迭代器可以是 `AsyncIterable<Uint8Array>`(含 Node Readable / fs.ReadStream),
 * 也可以由「一次只能读一遍的流」包一层:把流挂到迭代器闭包里,重开时重新 createReadStream。
 */
export interface AwbUploadSource {
  readonly size: number;
  openStream: () => AsyncIterable<Uint8Array>;
}

export interface AwbUploadStreamOptions {
  signal?: AbortSignal;
}

/**
 * Low-level request. Response body consumption is decided by the caller:
 * `collectBody` (bounded) for JSON/error paths, direct `res` streaming for
 * file paths. Never buffers the whole body here.
 *
 * `onResponse` 收到响应头即回调,请求体已由本函数写完并 `end()`(JSON 路径
 * 的请求体都是小负载,不存在背压问题)。
 */
function nodeRequestRaw(
  urlStr: string,
  opts: NodeRequestOptions = {},
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  collectBody: () => Promise<Buffer>;
  raw: http.IncomingMessage;
}> {
  return new Promise((resolve, reject) => {
    let u: URL;
    try {
      u = new URL(urlStr);
    } catch (err) {
      reject(err);
      return;
    }
    const isHttps = u.protocol === 'https:';
    const lib = isHttps ? https : http;
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    const body = opts.body ?? null;
    if (body && !headers['Content-Length'] && !headers['content-length']) {
      const len = typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength;
      headers['Content-Length'] = String(len);
    }
    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        method: opts.method || 'GET',
        headers,
        // Per-origin keep-alive pool instead of a fresh connection per request.
        agent: agentFor(u),
      },
      (res) => {
        noteAwbReachable();
        resolve({
          status: res.statusCode || 0,
          headers: res.headers,
          raw: res,
          collectBody: () => collectBounded(res, opts.maxResponseBytes ?? MAX_JSON_RESPONSE_BYTES),
        });
      },
    );
    req.on('error', (err) => {
      noteAwbRequestError(err);
      reject(err);
    });
    if (opts.signal) {
      if (opts.signal.aborted) {
        req.destroy(new Error('aborted'));
        reject(new Error('aborted'));
        return;
      }
      const onAbort = () => req.destroy(new Error('aborted'));
      opts.signal.addEventListener('abort', onAbort, { once: true });
      req.on('close', () => opts.signal?.removeEventListener('abort', onAbort));
    }
    if (body) req.write(body);
    req.end();
  });
}

/**
 * Open a request whose **body the caller writes** (E2c upload path).
 *
 * 与 `nodeRequestRaw` 不同:这里不写 body、不 end,返回 ClientRequest 与响应头
 * Promise。调用方按 head → chunks → tail 顺序写并尊重 backpressure,最后 end()。
 * 服务器若要等完整请求体才回响应,也不死锁——请求体在响应头等待期间持续流动。
 */
function openStreamingRequest(
  urlStr: string,
  opts: { headers?: Record<string, string> },
): {
  req: http.ClientRequest;
  response: Promise<{ status: number; headers: http.IncomingHttpHeaders; raw: http.IncomingMessage }>;
} {
  const u = new URL(urlStr);
  const isHttps = u.protocol === 'https:';
  const lib = isHttps ? https : http;
  const req = lib.request({
    protocol: u.protocol,
    hostname: u.hostname,
    port: u.port || (isHttps ? 443 : 80),
    path: `${u.pathname}${u.search}`,
    method: 'POST',
    headers: opts.headers ?? {},
    agent: agentFor(u),
  });
  const response = new Promise<{ status: number; headers: http.IncomingHttpHeaders; raw: http.IncomingMessage }>((resolve, reject) => {
    req.once('response', (res) => {
      noteAwbReachable();
      resolve({ status: res.statusCode || 0, headers: res.headers, raw: res });
    });
    req.once('error', (err) => {
      noteAwbRequestError(err);
      reject(err);
    });
  });
  return { req, response };
}

/**
 * 有界响应 collector:攒到的字节一超 `maxBytes` 立即销毁 socket 并抛
 * `response_too_large`,不再无界 concat。正常响应在 end 时一次性 concat——
 * 上界之内的一次性 concat 不是 E2 要消的内存账。
 */
async function collectBounded(res: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      res.destroy();
      reject(err);
    };
    res.on('data', (c) => {
      if (settled) return;
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      total += buf.byteLength;
      if (total > maxBytes) {
        fail(new AwbHttpError(`response exceeds ${maxBytes} bytes`, 'response_too_large'));
        return;
      }
      chunks.push(buf);
    });
    res.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
    res.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
  });
}

async function nodeJson<T>(
  urlStr: string,
  opts: NodeRequestOptions = {},
): Promise<NodeJsonResponse<T>> {
  const res = await nodeRequestRaw(urlStr, opts);
  const body = await res.collectBody();
  const rawText = body.toString('utf8');
  let json: T | null = null;
  if (rawText.trim()) {
    try {
      json = JSON.parse(rawText) as T;
    } catch {
      json = null;
    }
  }
  return { status: res.status, headers: res.headers, json, rawText };
}

export class AwbHttpClient {
  private readonly endpointProvider: AwbEndpointProvider;
  private readonly refresh: AwbRefresh | null;

  constructor(endpoint: string | AwbEndpointProvider, accessTokenOrRefresh: string | AwbRefresh) {
    if (typeof endpoint === 'string') {
      const baseUrl = endpoint.replace(/\/+$/, '');
      const accessToken = typeof accessTokenOrRefresh === 'string' ? accessTokenOrRefresh : '';
      this.endpointProvider = () => ({ baseUrl, accessToken });
      this.refresh = typeof accessTokenOrRefresh === 'function' ? accessTokenOrRefresh : null;
    } else {
      this.endpointProvider = endpoint;
      this.refresh = typeof accessTokenOrRefresh === 'function' ? accessTokenOrRefresh : null;
    }
  }

  get serverUrl(): string {
    return this.endpointProvider().baseUrl.replace(/\/+$/, '');
  }

  get accessToken(): string {
    return this.endpointProvider().accessToken;
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.accessToken}`,
      ...(extra ?? {}),
    };
  }

  private async withNodeRefresh<T>(request: () => Promise<T>): Promise<T> {
    try {
      return await request();
    } catch (error) {
      if (!(error instanceof AwbHttpError) || error.status !== 401 || !this.refresh) throw error;
      // 任何 401 都先换票,包括 auth_session_revoked:节点只知道「票的代数旧了」,
      // 分不清停用还是在别处退出(也可能只是本节点投影缺失);控制面换票才给得出准话,
      // 换票被拒时由 refreshAwbSession 统一清登录态回登录页。
      // auth_assignment_stale(迁移换了归属)与票自然过期,换一次新的就好。
      await this.refresh();
      return request();
    }
  }

  async requestJson<T = Record<string, unknown>>(
    path: string,
    options: AwbJsonRequestOptions = {},
  ): Promise<T> {
    const request = async (): Promise<T> => {
      const controller = new AbortController();
      const timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
      try {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (options.authenticated) Object.assign(headers, this.authHeaders());
        const r = await nodeJson<T & { error?: string; code?: string }>(joinUrl(this.serverUrl, path), {
          method: options.method ?? 'GET', headers,
          body: options.body === undefined ? null : JSON.stringify(options.body),
          signal: controller.signal,
        });
        if (r.status < 200 || r.status >= 300 || !r.json) {
          throw new AwbHttpError(r.json?.error || `request failed (${r.status})`,
            r.json?.code || 'request_failed', r.status);
        }
        return r.json;
      } catch (error) {
        if (timedOut) throw new AwbHttpError(`request ${path} timed out`, 'rpc_timeout');
        throw error;
      } finally {
        clearTimeout(timer);
      }
    };
    return options.authenticated ? this.withNodeRefresh(request) : request();
  }

  async health(): Promise<{ status: string }> {
    const r = await nodeJson<{ status: string }>(joinUrl(this.serverUrl, '/health'));
    if (r.status < 200 || r.status >= 300 || !r.json) {
      throw new AwbHttpError(`health ${r.status}`, 'health', r.status);
    }
    return r.json;
  }

  async rpc<T>(
    method: string,
    params: Record<string, unknown> = {},
    opts: { timeoutMs?: number; maxResponseBytes?: number } = {},
  ): Promise<T> {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    return this.withNodeRefresh(async () => {
      const controller = new AbortController();
      // `nodeRequestRaw` destroys the request on abort, so the resulting error is
      // indistinguishable from a plain transport failure. Remember that our own
      // deadline fired to map only that case to `rpc_timeout`.
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      try {
        const r = await nodeJson<{ result?: T; error?: string; code?: string }>(
          joinUrl(this.serverUrl, '/rpc'),
          {
            method: 'POST',
            headers: this.authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ method, params }),
            signal: controller.signal,
            maxResponseBytes: opts.maxResponseBytes,
          },
        );
        if (!r.json || typeof r.json !== 'object') {
          throw new AwbHttpError(
            `invalid/empty json for ${method} (${r.status}): ${r.rawText.slice(0, 200)}`,
            'bad_response',
            r.status,
          );
        }
        if (r.status < 200 || r.status >= 300 || r.json.error) {
          throw new AwbHttpError(
            r.json.error || `rpc ${method} failed`,
            r.json.code || 'rpc_error',
            r.status,
          );
        }
        if (r.json.result === undefined || r.json.result === null) {
          throw new AwbHttpError(`rpc ${method} returned empty result`, 'empty_result', r.status);
        }
        return r.json.result as T;
      } catch (error) {
        if (timedOut) {
          throw new AwbHttpError(`rpc ${method} timed out after ${timeoutMs}ms`, 'rpc_timeout');
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
    });
  }

  whoami(): Promise<Record<string, unknown>> {
    return this.rpc('whoami');
  }

  /**
   * 原始字节上传 → POST /fs/upload, streaming variant (E2c)。
   *
   * 文件字节就是请求体，元数据走 query（Server 先鉴权、再按块读并限量）；
   * 每块通过 `req.write` 的 backpressure(返回 false 时等 drain)送给 server，
   * **没有** `Buffer.concat([head, mid, tail])` 全量拼接。401 时重试 = 第二次调用
   * `openStream()` 重新取源,进度回调按字节推进(Phase 级,不逐 chunk 打扰上层)。
   *
   * `body` 为 `Uint8Array | ArrayBuffer | Blob` 时内部包成单块 source;
   * 大文件请直接传 `AwbUploadSource`(可重开),旧 `fsUpload` 保持字节入参兼容。
   */
  fsUploadStream(
    workspace: string,
    path: string,
    source: AwbUploadSource,
    _filename?: string,
    opts?: AwbUploadStreamOptions,
  ): Promise<{ path: string; size: number; written: boolean }> {
    return this.uploadRaw('/fs/upload', { workspace, path }, source, opts);
  }

  /**
   * Upload to any path the operator itself can write (POST /fs/operator/put).
   * The Server writes as the operator inside its sandbox; `workspace` anchors a
   * relative `path`, null means `path` is absolute.
   */
  fsOperatorPut(
    workspace: string | null,
    path: string,
    source: AwbUploadSource,
    overwrite: boolean,
    signal?: AbortSignal,
  ): Promise<{ path: string; size: number; written: boolean }> {
    return this.uploadRaw(
      '/fs/operator/put',
      { path, overwrite: overwrite ? 'true' : 'false', workspace: workspace ?? undefined },
      source,
      { signal },
    );
  }

  fsDesktopHostPut(source: AwbUploadSource, signal: AbortSignal): Promise<{ path: string; size: number; written: boolean }> {
    return this.uploadRaw('/fs/desktop-host/file', {}, source, { signal });
  }

  private uploadRaw(
    endpoint: string,
    query: Record<string, string | undefined>,
    source: AwbUploadSource,
    opts?: AwbUploadStreamOptions,
  ): Promise<{ path: string; size: number; written: boolean }> {
    return this.withNodeRefresh(async () => {
      const sendOnce = async (): Promise<{
        status: number;
        json: { result?: { path: string; size: number; written: boolean }; error?: string; code?: string } | null;
      }> => {
        // 请求体就是文件原始字节：元数据走 query。Server 先鉴权、再按 Content-Length
        // 与累计字节限流，未认证请求不会在解析 multipart 时被 spool 到节点 /tmp。
        const stream = source.openStream();
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries(query)) {
          if (value !== undefined) params.set(key, value);
        }
        const url = joinUrl(this.serverUrl, endpoint) + (params.size ? `?${params.toString()}` : '');

        const { req, response } = openStreamingRequest(url, {
          headers: this.authHeaders({
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(source.size),
          }),
        });
        // 请求被销毁(取消/对端断开)时,response promise 会被 'error' reject;
        // 取消路径里没人再 await 它,这里挂一个空 catch 防 unhandled rejection
        // (await 处仍持有同一 promise 的引用,成功/失败都能正常取到)。
        response.catch(() => undefined);

        const writeChunk = (chunk: Uint8Array | string): Promise<void> =>
          new Promise<void>((resolve, reject) => {
            const ok = req.write(chunk, (err?: Error | null) => {
              if (err) reject(err);
            });
            if (ok) {
              resolve();
              return;
            }
            req.once('drain', () => resolve());
            req.once('error', (err: Error) => reject(err));
          });

        // 中途取消:abort 信号触发时立刻销毁请求,迭代器由 for-await 终止;
        // destroy(err) 会同时以 'error' 事件送达 req(在 abort 场景 catch 已经
        // 在等 signal,因此这里静默销毁,不让错误成为 unhandled rejection)。
        let abortErr: Error | null = null;
        const onAbort = (): void => {
          abortErr = Object.assign(new Error('upload aborted'), { code: 'aborted' });
          req.destroy();
        };
        if (opts?.signal) {
          if (opts.signal.aborted) {
            req.destroy();
            throw Object.assign(new Error('upload aborted'), { code: 'aborted' });
          }
          opts.signal.addEventListener('abort', onAbort, { once: true });
        }

        try {
          for await (const chunk of stream) {
            if (abortErr) throw abortErr;
            await writeChunk(chunk);
          }
          if (abortErr) throw abortErr;
          req.end();
        } catch (err) {
          // 失败/取消:立刻断开;server 侧收到的字节不足 Content-Length,不会落位。
          req.destroy();
          throw err;
        } finally {
          opts?.signal?.removeEventListener('abort', onAbort);
        }

        const res = await response;
        if (res.status === 401) {
          // 未消费的 body 直接断开,让 keep-alive 连接回收;withNodeRefresh 会
          // refresh 后重试 → sendOnce 再次调用 source.openStream()(第二次)。
          res.raw.destroy();
          throw new AwbHttpError('upload unauthorized', 'auth_invalid', 401);
        }
        // 响应体:有界 collector(JSON/错误体都是小负载)。
        const body = await collectBounded(res.raw, MAX_JSON_RESPONSE_BYTES).catch(() =>
          Buffer.alloc(0),
        );
        const rawText = body.toString('utf8');
        let json: { result?: { path: string; size: number; written: boolean }; error?: string; code?: string } | null =
          null;
        if (rawText.trim()) {
          try {
            json = JSON.parse(rawText) as NonNullable<typeof json>;
          } catch {
            json = null;
          }
        }
        return { status: res.status, json };
      };

      return await this.finishUpload(sendOnce());
    });
  }

  private async finishUpload(
    pending: Promise<{
      status: number;
      json: { result?: { path: string; size: number; written: boolean }; error?: string; code?: string } | null;
    }>,
  ): Promise<{ path: string; size: number; written: boolean }> {
    const r = await pending;
    if (!r.json || typeof r.json !== 'object') {
      throw new AwbHttpError(`empty fs_upload body (${r.status})`, 'bad_response', r.status);
    }
    if (r.status < 200 || r.status >= 300 || r.json.error) {
      throw new AwbHttpError(
        r.json.error || 'fs_upload failed',
        r.json.code || 'rpc_error',
        r.status,
      );
    }
    if (!r.json.result) {
      throw new AwbHttpError('fs_upload returned empty result', 'empty_result', r.status);
    }
    return r.json.result;
  }

  /**
   * 原始字节上传 → POST /fs/upload。
   * 小负载(内存里已有的字节)入口;大文件走 `fsUploadStream` + `AwbUploadSource`。
   */
  async fsUpload(
    workspace: string,
    path: string,
    body: Uint8Array | ArrayBuffer | Blob,
    filename?: string,
  ): Promise<{ path: string; size: number; written: boolean }> {
    const bytes =
      body instanceof ArrayBuffer
        ? new Uint8Array(body)
        : body instanceof Uint8Array
          ? body
          : new Uint8Array(await (body as Blob).arrayBuffer());
    return this.fsUploadStream(workspace, path, singleChunkSource(bytes), filename);
  }

  /** Base64 RPC write for small binary payloads. */
  fsWriteBytes(
    workspace: string,
    path: string,
    contentBase64: string,
  ): Promise<{ path: string; size: number; written: boolean }> {
    return this.rpc('fs_write_bytes', {
      workspace,
      path,
      content_base64: contentBase64,
    });
  }

  /**
   * Stream one file's bytes (E2b).
   *
   * 返回的 `Response` 直接包着网络 stream:调用方 `body.getReader()` 边收边消费,
   * 首 chunk 在 EOF 前可见,500MB 下载不再有第二份完整内存副本。错误响应仍是
   * 有界 JSON collector;401 依然走换票重发(此时 stream 未开始消费)。
   *
   * `workspace` null = `path` is an absolute path outside any workspace but still
   * inside the operator's own personal root (chat-file fetch); the Server decides
   * whether it is in scope and answers `fs_path_escape` when it is not.
   */
  /** `range` 原样转给节点(`bytes=a-b`),节点回 206 + Content-Range:播放视频按需分段取。 */
  fsDownload(
    workspace: string | null,
    path: string,
    range?: string | null,
    signal?: AbortSignal,
  ): Promise<Response> {
    return this.downloadFrom('/fs/download', workspace, path, signal, range);
  }

  /**
   * Stream any file the operator itself can read (GET /fs/operator/get), read
   * as the operator inside its sandbox. `workspace` anchors a relative `path`.
   * Content-Length carries the size; a short body means the read broke midway.
   */
  fsOperatorGet(workspace: string | null, path: string, signal?: AbortSignal): Promise<Response> {
    return this.downloadFrom('/fs/operator/get', workspace, path, signal);
  }

  fsDesktopHostGet(signal: AbortSignal): Promise<Response> {
    return this.downloadFrom('/fs/desktop-host/file', null, '', signal);
  }

  private async downloadFrom(
    endpoint: string,
    workspace: string | null,
    path: string,
    signal?: AbortSignal,
    range?: string | null,
  ): Promise<Response> {
    return this.withNodeRefresh(async () => {
      const query = new URLSearchParams(workspace ? { workspace, path } : { path });
      const res = await nodeRequestRaw(`${joinUrl(this.serverUrl, endpoint)}?${query}`, {
        headers: range ? { ...this.authHeaders(), Range: range } : this.authHeaders(),
        signal,
      });
      if (res.status < 200 || res.status >= 300) {
        // 错误响应:有界 collector 解析 JSON 错误体(而非消费文件流)。
        let message = `fs_download failed (${res.status})`;
        let code = 'fs_download';
        try {
          const payload = JSON.parse((await res.collectBody()).toString('utf8')) as {
            error?: string;
            code?: string;
          };
          message = payload.error || message;
          code = payload.code || code;
        } catch {
          // Non-JSON error response.
        }
        res.raw.destroy();
        throw new AwbHttpError(message, code, res.status);
      }
      return responseFromIncoming(res.raw, res.status, res.headers);
    });
  }
}

/**
 * Wrap a Node IncomingMessage into a WHATWG Response without buffering it.
 * Web stream comes from `Readable.toWeb`, so every reader chunk is a network
 * chunk — no intermediate full-body copy anywhere on the download path.
 */
function responseFromIncoming(
  incoming: http.IncomingMessage,
  status: number,
  incomingHeaders: http.IncomingHttpHeaders,
): Response {
  const nodeStream = incoming as unknown as import('node:stream').Readable;
  const webStream = nodeStreamToWeb(nodeStream);
  const headers: Record<string, string> = {
    'Content-Type': String(incomingHeaders['content-type'] || 'application/octet-stream'),
  };
  // 分段下载靠这三个头把总长和本段位置带给 <video>。
  for (const name of ['content-length', 'content-range', 'accept-ranges']) {
    const value = incomingHeaders[name];
    if (typeof value === 'string') headers[name] = value;
  }
  return new Response(webStream, { status, headers });
}

function nodeStreamToWeb(stream: import('node:stream').Readable): ReadableStream<Uint8Array> {
  const { Readable } = require('node:stream') as {
    Readable: import('node:stream').Readable & {
      toWeb: (s: import('node:stream').Readable) => ReadableStream;
    };
  };
  return Readable.toWeb(stream) as ReadableStream<Uint8Array>;
}

/** Wrap in-memory bytes as a single-chunk re-openable source. */
export function singleChunkSource(bytes: Uint8Array): AwbUploadSource {
  return {
    size: bytes.byteLength,
    openStream: async function* () {
      yield bytes;
    },
  };
}

// silence unused if tree-shaken differently
void (null as unknown as JsonObject);
