type SessionsSubscribedListener = (controllerDeviceId: string) => void;

type MirrorCache = {
  clearAll(): Promise<void>;
};

const mirrorCache: MirrorCache = {
  async clearAll() {},
};

export class MirrorCachePurgeError extends Error {
  readonly root = '';
  readonly remaining: string[] = [];
  readonly barriers: string[] = [];
  readonly tombstones: string[] = [];
}

export function initDeviceLinkService(_options?: {
  onUpdateRelaunchBusyChanged?: (busy: boolean) => void;
}): void {}

export async function releaseDeviceLinkOwnershipBeforeLogout(): Promise<void> {}
export function handleDeviceLinkSystemResume(): void {}
export function getUpdateRelaunchControllers(): string[] {
  return [];
}
export function hasInFlightRemoteInvokes(): boolean {
  return false;
}
export function pushSessionActivityToController(_deviceId: string, _payload: unknown): void {}
export function setSessionsSubscribedListener(_listener: SessionsSubscribedListener): void {}
export function registerDeviceLinkIpc(): void {}
export function deviceLinkIpcDeps(): Record<string, never> {
  return {};
}
export async function deviceLinkHandleInvoke(
  _deps?: unknown,
  _deviceId?: string,
  _channel?: string,
  _args?: unknown,
): Promise<never> {
  throw new Error('device-link is unavailable in Kwork');
}
export function setMirrorCacheReadGate(_gate: Promise<unknown>): void {}
export function getMirrorCache(): MirrorCache {
  return mirrorCache;
}
export async function drainPurgeQueue(): Promise<{ purged: number; pending: number }> {
  return { purged: 0, pending: 0 };
}
export async function enqueuePurge(
  _root?: string,
  _paths?: readonly string[],
  _barriers?: readonly string[],
  _tombstones?: readonly string[],
): Promise<void> {}
export function assertCaptureHealthy(): void {}
