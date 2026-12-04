/**
 * Team 模式的控制面 HTTP 通道（main 进程）。
 *
 * 渲染进程只拿得到 `/team/v1/...` 的结果，节点票留在 main（与 AWB 其它通道一致）。
 * 401 先拿当前票换一枚新的再重试一次（换票被拒时 refreshAwbSession 统一回登录页）。
 */
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { createReadStream, createWriteStream, promises as fs } from 'node:fs';
import nodePath from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { gunzip } from 'node:zlib';

import { captureAwbAccount, getAwbControlPlaneUrl, refreshAwbSession } from '../awb/controlPlane.js';
import { readAwbSessionCredentials, resolveAwbControlPlaneUrl } from '../awb/store.js';

export class TeamHttpError extends Error {
  readonly code: string;
  readonly status: number;
  readonly data: unknown;

  constructor(message: string, code = 'team_error', status = 0, data?: unknown) {
    super(message);
    this.name = 'TeamHttpError';
    this.code = code;
    this.status = status;
    this.data = data;
  }
}

export const TEAM_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type TeamMethod = (typeof TEAM_METHODS)[number];

const DESKTOP_HOST_PATH = '/team/v1/desktop-host/';
let desktopHostDeviceKey: string | undefined;

export function setDesktopHostDeviceKey(key: string): void {
  desktopHostDeviceKey = key;
}

const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 120_000;
//: Team 附件 / 项目 zip 的上传、下载上限，与服务端 awb_cp.team.blobs.MAX_BLOB_BYTES 对齐。
export const TEAM_BLOB_MAX_BYTES = 512 * 1024 * 1024;

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export interface TeamEndpoint {
  baseUrl: string;
  token: string;
}

export function currentTeamEndpoint(): TeamEndpoint {
  const creds = readAwbSessionCredentials();
  if (!creds) throw new TeamHttpError('not signed in', 'not_configured', 401);
  let baseUrl: string;
  try {
    baseUrl = resolveAwbControlPlaneUrl(creds);
  } catch {
    baseUrl = getAwbControlPlaneUrl();
  }
  return { baseUrl: baseUrl.replace(/\/+$/, ''), token: creds.nodeAccessToken };
}

export function requestRaw(
  url: string,
  options: { method: string; headers?: Record<string, string>; body?: Buffer | null; timeoutMs?: number; maxResponseBytes?: number; signal?: AbortSignal },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const fail = (error: Error) => reject(error instanceof TeamHttpError ? error :
      options.signal?.aborted ? canceledRead() : new TeamHttpError(error.message, 'network'));
    const req = lib.request(
      u,
      { method: options.method, headers: options.headers, timeout: options.timeoutMs ?? REQUEST_TIMEOUT_MS, signal: options.signal },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > Math.min(options.maxResponseBytes ?? MAX_RESPONSE_BYTES, MAX_RESPONSE_BYTES)) {
            req.destroy(new TeamHttpError('response too large', 'response_too_large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          if (res.headers['content-encoding'] !== 'gzip') {
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
            return;
          }
          // 控制面按 Accept-Encoding 压缩大 JSON；解压后同样受响应上限约束
          gunzip(body, { maxOutputLength: MAX_RESPONSE_BYTES }, (error, plain) => {
            if (error) reject(new TeamHttpError(`invalid compressed response: ${error.message}`, 'network'));
            else resolve({ status: res.statusCode ?? 0, headers: res.headers, body: plain });
          });
        });
        res.on('error', fail);
      },
    );
    req.on('timeout', () => req.destroy(new TeamHttpError('request timed out', 'timeout')));
    req.on('error', fail);
    if (options.body) req.write(options.body);
    req.end();
  });
}

const canceledRead = () => new TeamHttpError('request canceled', 'request_canceled', 499);

function parseEnvelope<T>(res: RawResponse): T {
  let json: Record<string, unknown> | null = null;
  try {
    json = res.body.length ? (JSON.parse(res.body.toString('utf8')) as Record<string, unknown>) : null;
  } catch {
    json = null;
  }
  if (res.status < 200 || res.status >= 300) {
    const message = typeof json?.error === 'string' ? json.error : `request failed (${res.status})`;
    const code = typeof json?.code === 'string' ? json.code : 'request_failed';
    throw new TeamHttpError(message, code, res.status, json?.data);
  }
  return (json && 'result' in json ? json.result : json) as T;
}

async function withRefresh<T>(send: (endpoint: TeamEndpoint) => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw canceledRead();
  const endpoint = currentTeamEndpoint();
  const readCurrent = captureAwbAccount();
  let result: T;
  try {
    result = await send(endpoint);
  } catch (error) {
    if (!(error instanceof TeamHttpError) || error.status !== 401 || error.code === 'not_configured') throw error;
    if (signal?.aborted) throw canceledRead();
    readCurrent();
    await refreshAwbSession();
    if (signal?.aborted) throw canceledRead();
    readCurrent();
    result = await send(currentTeamEndpoint());
  }
  if (signal?.aborted) throw canceledRead();
  readCurrent();
  return result;
}

export function assertTeamPath(path: unknown): string {
  if (typeof path !== 'string' || !path.startsWith('/team/v1/') || path.includes('..')
    || isDesktopHostPath(path)) {
    throw new TeamHttpError('invalid team path', 'invalid_path', 400);
  }
  return path;
}

function isDesktopHostPath(path: string): boolean {
  try {
    const decoded = decodeURIComponent(new URL(path, 'http://localhost').pathname)
      .replaceAll('\\', '/').replace(/\/{2,}/g, '/');
    return decoded === DESKTOP_HOST_PATH.slice(0, -1) || decoded.startsWith(DESKTOP_HOST_PATH);
  } catch {
    return true;
  }
}

export function teamDesktopHostRequest<T>(action: string, body: unknown, signal?: AbortSignal): Promise<T> {
  if (!/^(poll|hcr_[A-Za-z0-9_-]+\/(prepare|result))$/.test(action) || !desktopHostDeviceKey) {
    throw new TeamHttpError('本机工具未配置。', 'host_device_required');
  }
  return requestTeamJson<T>('POST', DESKTOP_HOST_PATH + action, body, signal);
}

/** JSON 请求，返回服务端 `{result}` 里的值。 */
export function teamRequest<T = unknown>(method: TeamMethod, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  assertTeamPath(path);
  return requestTeamJson<T>(method, path, body, signal);
}

function requestTeamJson<T>(method: TeamMethod, path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
  return withRefresh(async ({ baseUrl, token }) => {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, 'Accept-Encoding': 'gzip' };
    if (desktopHostDeviceKey && method !== 'GET') headers['X-Kwork-Host-Device'] = desktopHostDeviceKey;
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(payload.length);
    }
    const response = await requestRaw(baseUrl + path, { method, headers, body: payload, signal });
    if (method === 'GET' && response.status === 499) throw canceledRead();
    return parseEnvelope<T>(response);
  }, signal);
}

/** 上传原始字节到 `/team/v1/spaces/{id}/blobs`，返回 blob 视图。 */
export function teamUploadBlob<T = unknown>(
  spaceId: string,
  file: { filename: string; contentType?: string; data: Buffer; guestCommentId?: string },
): Promise<T> {
  const path = `/team/v1/spaces/${encodeURIComponent(spaceId)}/blobs`;
  return withRefresh(async ({ baseUrl, token }) =>
    parseEnvelope<T>(
      await requestRaw(baseUrl + path, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': file.contentType || 'application/octet-stream',
          'Content-Length': String(file.data.length),
          'X-Filename': encodeURIComponent(file.filename),
          ...(file.guestCommentId ? { 'X-Guest-Comment': file.guestCommentId } : {}),
        },
        body: file.data,
        timeoutMs: 600_000,
      }),
    ),
  );
}

/** 下载 `/team/v1/blobs/{id}` 的原始字节。 */
export function teamDownloadBlob(blobId: string): Promise<Buffer> {
  const path = `/team/v1/blobs/${encodeURIComponent(blobId)}`;
  return withRefresh(async ({ baseUrl, token }) => {
    const res = await requestRaw(baseUrl + path, { method: 'GET', headers: { Authorization: `Bearer ${token}` } });
    if (res.status < 200 || res.status >= 300) parseEnvelope(res);
    return res.body;
  });
}

interface RawStreamResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  stream: http.IncomingMessage;
}

function openRaw(
  url: string,
  options: { method: string; headers?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal },
): Promise<RawStreamResponse> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(
      u,
      { method: options.method, headers: options.headers, signal: options.signal, timeout: options.timeoutMs ?? REQUEST_TIMEOUT_MS },
      (res) => resolve({ status: res.statusCode ?? 0, headers: res.headers, stream: res }),
    );
    req.on('timeout', () => req.destroy(new TeamHttpError('request timed out', 'timeout')));
    req.on('error', (err) => reject(err instanceof TeamHttpError ? err : new TeamHttpError(err.message, 'network')));
    req.end();
  });
}

/** 带请求体的流式上传：请求体从文件读，响应（JSON）照旧有上限。 */
function requestStreaming(
  url: string,
  options: { method: string; headers?: Record<string, string>; bodyPath: string; timeoutMs?: number; maxResponseBytes?: number },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(
      u,
      { method: options.method, headers: options.headers, timeout: options.timeoutMs ?? REQUEST_TIMEOUT_MS },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > (options.maxResponseBytes ?? MAX_RESPONSE_BYTES)) {
            req.destroy(new TeamHttpError('response too large', 'response_too_large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new TeamHttpError('request timed out', 'timeout')));
    req.on('error', (err) => reject(err instanceof TeamHttpError ? err : new TeamHttpError(err.message, 'network')));
    const source = createReadStream(options.bodyPath);
    source.on('error', (err) => req.destroy(new TeamHttpError(err.message, 'network')));
    source.pipe(req);
  });
}

async function readLimited(stream: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) {
      stream.destroy();
      throw new TeamHttpError('file too large', 'team_blob_too_large', 413);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseErrorBody(body: Buffer, status = 0): never {
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
  } catch {
    json = null;
  }
  throw new TeamHttpError(
    typeof json?.error === 'string' ? json.error : 'request failed',
    typeof json?.code === 'string' ? json.code : 'request_failed',
    status,
    json?.data,
  );
}

/** 从文件流式上传到 `/team/v1/spaces/{id}/blobs`（不再整份读进内存）。 */
export function teamUploadBlobFromFile<T = unknown>(
  spaceId: string,
  filePath: string,
  file: { filename?: string; contentType?: string; guestCommentId?: string },
): Promise<T> {
  const urlPath = `/team/v1/spaces/${encodeURIComponent(spaceId)}/blobs`;
  return withRefresh(async ({ baseUrl, token }) => {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) throw new TeamHttpError('file not found', 'invalid_params', 400);
    if (stat.size > TEAM_BLOB_MAX_BYTES) {
      throw new TeamHttpError('file too large', 'team_blob_too_large', 413);
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'Content-Type': file.contentType || 'application/octet-stream',
      'Content-Length': String(stat.size),
      'X-Filename': encodeURIComponent(file.filename || 'file'),
      ...(file.guestCommentId ? { 'X-Guest-Comment': file.guestCommentId } : {}),
    };
    if (stat.size === 0) {
      return parseEnvelope<T>(
        await requestRaw(baseUrl + urlPath, { method: 'POST', headers, body: Buffer.alloc(0), timeoutMs: 600_000 }),
      );
    }
    return parseEnvelope<T>(
      await requestStreaming(baseUrl + urlPath, { method: 'POST', headers, bodyPath: filePath, timeoutMs: 600_000 }),
    );
  });
}

/** 流式下载到文件；超过 ``maxBytes`` 或中途失败都会删掉半截文件。 */
export function teamDownloadBlobToFile(
  blobId: string,
  destPath: string,
  options: { maxBytes?: number } = {},
): Promise<number> {
  return teamDownloadToFile(`/team/v1/blobs/${encodeURIComponent(blobId)}`, destPath, options);
}

/** 把团队接口 `urlPath`（附件、项目文件）的响应体流式写进 `destPath`。返回字节数。 */
export function teamDownloadToFile(
  urlPath: string,
  destPath: string,
  options: { maxBytes?: number; signal?: AbortSignal; onProgress?: (bytes: number, total: number) => void } = {},
): Promise<number> {
  const maxBytes = options.maxBytes ?? TEAM_BLOB_MAX_BYTES;
  return withRefresh(async ({ baseUrl, token }) => {
    const res = await openRaw(baseUrl + urlPath, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      timeoutMs: 600_000,
      signal: options.signal,
    });
    if (res.status < 200 || res.status >= 300) {
      parseErrorBody(await readLimited(res.stream, 1024 * 1024), res.status);
    }
    const declared = Number(res.headers['content-length'] || 0);
    if (declared > maxBytes) {
      res.stream.destroy();
      throw new TeamHttpError('file too large', 'team_blob_too_large', 413);
    }
    let size = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (size > maxBytes) callback(new TeamHttpError('file too large', 'team_blob_too_large', 413));
        else {
          options.onProgress?.(size, declared);
          callback(null, chunk);
        }
      },
    });
    // 先写到同目录的临时文件，写完再换上去：用户「另存为」覆盖一个已有文件时，下载中途失败不能把原文件弄没
    const tmp = nodePath.join(nodePath.dirname(destPath), `.${nodePath.basename(destPath)}.${randomUUID()}.part`);
    try {
      await pipeline(res.stream, counter, createWriteStream(tmp, { flags: 'wx' }), { signal: options.signal });
      options.signal?.throwIfAborted();
      await fs.rename(tmp, destPath);
      return size;
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  }, options.signal);
}

/** 读附件字节（应用内预览）：先看 Content-Length，超过上限直接拒绝，不把整份下下来。 */
export function teamDownloadBlobLimited(blobId: string, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
  return teamDownloadLimited(`/team/v1/blobs/${encodeURIComponent(blobId)}`, maxBytes, signal);
}

/** 读团队接口 `urlPath` 的响应体（应用内预览），超过上限报 413 team_preview_too_large。 */
export function teamDownloadLimited(urlPath: string, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
  return withRefresh(async ({ baseUrl, token }) => {
    const res = await openRaw(baseUrl + urlPath, { method: 'GET', headers: { Authorization: `Bearer ${token}` }, signal });
    if (res.status < 200 || res.status >= 300) {
      parseErrorBody(await readLimited(res.stream, 1024 * 1024), res.status);
    }
    const declared = Number(res.headers['content-length'] || 0);
    if (declared > maxBytes) {
      res.stream.destroy();
      throw new TeamHttpError('file too large to preview', 'team_preview_too_large', 413);
    }
    try {
      return await readLimited(res.stream, maxBytes);
    } catch (error) {
      if (error instanceof TeamHttpError && error.code === 'team_blob_too_large') {
        throw new TeamHttpError('file too large to preview', 'team_preview_too_large', 413);
      }
      throw error;
    }
  }).catch((error) => {
    if (signal?.aborted) throw canceledRead();
    throw error;
  });
}

/** 把本机文件流式 PUT 到团队接口 `urlPath`（共享文件夹上传）。 */
export function teamPutFile<T = unknown>(urlPath: string, filePath: string): Promise<T> {
  return withRefresh(async ({ baseUrl, token }) => {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) throw new TeamHttpError('file not found', 'invalid_params', 400);
    if (stat.size > TEAM_BLOB_MAX_BYTES) throw new TeamHttpError('file too large', 'team_project_file_too_large', 413);
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(stat.size),
    };
    if (stat.size === 0) {
      return parseEnvelope<T>(await requestRaw(baseUrl + urlPath, { method: 'PUT', headers, body: Buffer.alloc(0), timeoutMs: 600_000 }));
    }
    return parseEnvelope<T>(await requestStreaming(baseUrl + urlPath, { method: 'PUT', headers, bodyPath: filePath, timeoutMs: 600_000 }));
  });
}
