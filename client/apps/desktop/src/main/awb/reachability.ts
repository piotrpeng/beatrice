/**
 * 能不能连上 AWB Server：所有发往 Server 的 HTTP 请求在底层（httpClient）上报，
 * 收到任何响应（含 4xx/5xx）算连得上，按错误码判断断网。只在「在线 ↔ 离线」翻转时
 * 通知一次，ipc 据此广播 `awb:changed`，离线横幅自己出现、自己消失。
 *
 * 不依赖 electron，httpClient 和 store 都能直接引。
 */

/**
 * 算断网的错误码。`ECONNRESET` / `socket hang up` 不算：复用一条被 Server 刚关掉的
 * keep-alive 连接时偶尔会碰上，下一个请求就好了，算进来横幅会一闪一闪。
 */
const NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'EHOSTDOWN',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

let offline = false;
const listeners = new Set<(offline: boolean) => void>();

function set(next: boolean): void {
  if (offline === next) return;
  offline = next;
  for (const fn of listeners) fn(next);
}

export function isAwbNetworkError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && NETWORK_ERROR_CODES.has(code);
}

/** 收到了 Server 的响应。 */
export function noteAwbReachable(): void {
  set(false);
}

/** 请求在拿到响应前失败；不是断网类错误就不动状态。 */
export function noteAwbRequestError(error: unknown): void {
  if (isAwbNetworkError(error)) set(true);
}

export function isAwbOffline(): boolean {
  return offline;
}

/** 订阅在线 / 离线翻转，返回退订函数。 */
export function onAwbReachabilityChange(fn: (offline: boolean) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
