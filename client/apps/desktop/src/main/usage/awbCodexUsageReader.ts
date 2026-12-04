import type { RateLimitSnapshot } from '../usageBroadcaster.js';

interface Deps {
  readIdentity(): string | null;
  onIdentityChanged(listener: () => void): () => void;
  fetchSnapshot(onUnavailable: () => void): Promise<RateLimitSnapshot | null>;
  clearSnapshot(): Promise<void>;
  readCachedSnapshot(): Promise<RateLimitSnapshot | null>;
  recordSnapshot(snapshot: RateLimitSnapshot, isCurrent: () => boolean): Promise<void>;
  onError(error: unknown): void;
}

export interface AwbCodexUsageReader {
  (): Promise<RateLimitSnapshot | null>;
  captureIdentity(): () => boolean;
  refreshFailed(): boolean;
}

/** 节点额度只复用同一身份的成功查询，不从上个节点的持久化槽拼接窗口。 */
export function createAwbCodexUsageReader(deps: Deps): AwbCodexUsageReader {
  let identity: string | null | undefined;
  let generation = 0;
  let snapshot: RateLimitSnapshot | null = null;
  let failed = false;
  let inflight: Promise<RateLimitSnapshot | null> | null = null;
  let clearing: Promise<void> = Promise.resolve();

  function syncIdentity(): void {
    const next = deps.readIdentity();
    if (identity === next) return;
    identity = next;
    generation += 1;
    snapshot = null;
    failed = false;
    inflight = null;
    clearing = deps.clearSnapshot().catch(deps.onError);
  }
  let subscribed = false;
  function ensureIdentity(): void {
    if (!subscribed) {
      deps.onIdentityChanged(syncIdentity);
      subscribed = true;
    }
    syncIdentity();
  }
  function captureIdentity(): () => boolean {
    ensureIdentity();
    const startedAt = generation;
    return () => {
      syncIdentity();
      return generation === startedAt;
    };
  }
  const read = () => {
    ensureIdentity();
    if (!identity) return Promise.resolve(null);
    if (inflight) return inflight;
    const isCurrent = captureIdentity();
    const request = (async () => {
      await clearing;
      if (!isCurrent()) return null;
      try {
        let unavailable = false;
        const next = await deps.fetchSnapshot(() => { unavailable = true; });
        if (!isCurrent()) return null;
        if (next) {
          await deps.recordSnapshot(next, isCurrent);
          if (!isCurrent()) return null;
          snapshot = next;
          failed = false;
        } else if (unavailable) {
          snapshot = null;
          failed = false;
          await deps.clearSnapshot();
        } else {
          failed = true;
          // daemon 的逐轮推送可能比上次 RPC 更新；临时失败时保留最新的同节点缓存。
          const cached = await deps.readCachedSnapshot();
          if (!isCurrent()) return null;
          snapshot = cached ?? snapshot;
        }
        return isCurrent() ? snapshot : null;
      } catch (error) {
        deps.onError(error);
        if (!isCurrent()) return null;
        failed = true;
        const cached = await deps.readCachedSnapshot().catch(() => null);
        return isCurrent() ? cached ?? snapshot : null;
      }
    })();
    inflight = request;
    void request.finally(() => { if (inflight === request) inflight = null; });
    return request;
  };
  return Object.assign(read, {
    captureIdentity,
    refreshFailed: () => {
      ensureIdentity();
      return failed;
    },
  });
}
