/**
 * Team 附件字节缓存：按 blob_id 存 **Blob 本身**，按总字节数做 LRU。
 *
 * 页面组件在自己的 effect 里 `URL.createObjectURL` / `revokeObjectURL`，所以淘汰缓存里的一项
 * 不会让页面上正在显示的图片 / 视频失效（object URL 还持有那份 Blob）。
 */
import { teamApi } from './api';

//: 同一时刻最多缓存多少字节的附件（原始图片 / 音视频）。
const MAX_BYTES = 64 * 1024 * 1024;

const entries = new Map<string, Blob>();
const inflight = new Map<string, Promise<Blob>>();
let totalBytes = 0;

export function cachedBlob(blobId: string): Blob | null {
  const blob = entries.get(blobId);
  if (!blob) return null;
  // Map 的插入顺序当 LRU：命中后挪到末尾。
  entries.delete(blobId);
  entries.set(blobId, blob);
  return blob;
}

export function putBlob(blobId: string, blob: Blob): void {
  if (!blobId || blob.size > MAX_BYTES) return;
  const previous = entries.get(blobId);
  if (previous) {
    totalBytes -= previous.size;
    entries.delete(blobId);
  }
  entries.set(blobId, blob);
  totalBytes += blob.size;
  for (const [key, value] of entries) {
    if (totalBytes <= MAX_BYTES) break;
    entries.delete(key);
    totalBytes -= value.size;
  }
}

export function loadBlob(blobId: string, contentType?: string): Promise<Blob> {
  const hit = cachedBlob(blobId);
  if (hit) return Promise.resolve(hit);
  const pending = inflight.get(blobId);
  if (pending) return pending;
  const request = Promise.resolve()
    .then(() => teamApi.readBlob(blobId))
    .then((bytes) => {
      const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], contentType ? { type: contentType } : undefined);
      putBlob(blobId, blob);
      return blob;
    })
    .finally(() => inflight.delete(blobId));
  inflight.set(blobId, request);
  return request;
}

/** 测试用：清空缓存与在途请求。 */
export function resetBlobCacheForTests(): void {
  entries.clear();
  inflight.clear();
  totalBytes = 0;
}
