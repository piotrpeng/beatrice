// Modified by the Kwork project.
import { useMemo, useSyncExternalStore } from 'react';
import {
  getDataOwnerGeneration,
  isDataOwnerIdCurrent,
} from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { isRemoteSessionSticky, subscribeTurnChangeSetUpdated } from '@/lib/makerTransport';
import { isAwbBackedSession } from '../../../shared/awbProfile';
import type { TurnChangeSetSummary } from '../../../shared/turnChangeSet';

const EMPTY: TurnChangeSetSummary[] = [];
const MAX_CACHED_SESSIONS = 24;

/**
 * turn-change-set(逐轮改动卡片)是否允许在这个会话上订阅 / 展示。
 *
 * 必须与采集侧(main 的 turn-change-set store,按 isAwbBackedSession 口径产出摘要)
 * 同一判据 —— 这里曾经判 isAwbRemoteHostId(窄口径,只认 remoteHostId==='awb'),
 * SSH 项目的 remoteHostId 是具体 host id 不是 'awb',于是采集侧已经记下的改动摘要
 * 在这里被判成不允许展示,卡片"录了看不到"。
 *
 * isDeviceLinkSticky 由调用方传入 isRemoteSessionSticky(sessionId) 的结果 ——
 * 该判定依赖全局会话注册表(与 relay 重连时序有关),不适合放进这个纯函数。
 *
 * 返回类型是 `sessionId is string` 类型谓词:调用方原本靠内联 `!sessionId ||`
 * 让 TS 把后续代码里的 sessionId 收窄成 string,换成函数调用后若只声明 boolean
 * 会丢掉这次收窄,后面 subscribeTurnChangeSetUpdated(sessionId, …) 等调用会报
 * "string | undefined 不能赋给 string"。
 */
export function isTurnChangeSetsEnabledForSession(
  sessionId: string | null | undefined,
  workingDir: string | null | undefined,
  remoteHostId: string | null | undefined,
  isDeviceLinkSticky: boolean,
): sessionId is string {
  if (!sessionId) return false;
  const remoteChangeSetsAllowed = remoteHostId === null || isAwbBackedSession(workingDir, remoteHostId);
  if (!remoteChangeSetsAllowed) return false;
  // Exact patches fail closed for device-link controlled sessions (2 MiB frame
  // limit; see subscribeTurnChangeSetUpdated) — unless the underlying session is
  // itself AWB/SSH-backed, whose patches route through the local push path.
  return !isDeviceLinkSticky || isAwbBackedSession(workingDir, remoteHostId);
}

/** Rebuildable, owner-scoped summaries only; exact patches remain in Main. */
interface Entry {
  summaries: TurnChangeSetSummary[];
  listeners: Set<() => void>;
  pending: Promise<void> | null;
  generation: number;
  updates: Map<string, TurnChangeSetSummary>;
  unsubscribe: (() => void) | null;
}

const cache = new Map<string, Entry>();
let cacheOwner = getDataOwnerGeneration();

function entryFor(sessionId: string): Entry {
  // Same-owner repairs advance generation without changing the storage
  // namespace. Keep already rendered cards until the owner actually changes.
  if (!isDataOwnerIdCurrent(cacheOwner)) {
    for (const entry of cache.values()) entry.unsubscribe?.();
    cache.clear();
    cacheOwner = getDataOwnerGeneration();
  }
  let entry = cache.get(sessionId);
  if (!entry) {
    entry = {
      summaries: EMPTY,
      listeners: new Set(),
      pending: null,
      generation: 0,
      updates: new Map(),
      unsubscribe: null,
    };
  }
  // LRU eviction never disconnects a mounted view (split panes may share an entry).
  cache.delete(sessionId);
  cache.set(sessionId, entry);
  for (const [key, value] of cache) {
    if (cache.size <= MAX_CACHED_SESSIONS) break;
    if (key !== sessionId && value.listeners.size === 0) cache.delete(key);
  }
  return entry;
}

function publish(entry: Entry, summaries: TurnChangeSetSummary[]) {
  entry.summaries = summaries.sort((a, b) => a.createdAt - b.createdAt);
  for (const listener of entry.listeners) listener();
}

/** Show cached cards on the first message paint, then refresh from authoritative data. */
export function useTurnChangeSets(
  sessionId: string | undefined,
  workingDir: string | null | undefined,
  remoteHostId: string | null | undefined,
) {
  const remote = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    () => Boolean(sessionId && isRemoteSessionSticky(sessionId)),
    () => false,
  );
  const enabled = isTurnChangeSetsEnabledForSession(sessionId, workingDir, remoteHostId, remote);
  const owner = getDataOwnerGeneration();
  const store = useMemo(() => {
    if (!enabled || !sessionId) return { getSnapshot: () => EMPTY, subscribe: () => () => {} };
    const entry = entryFor(sessionId);
    const current = () =>
      isDataOwnerIdCurrent(owner) &&
      cache.get(sessionId) === entry &&
      isTurnChangeSetsEnabledForSession(
        sessionId,
        workingDir,
        remoteHostId,
        isRemoteSessionSticky(sessionId),
      );
    return {
      getSnapshot: () => (current() ? entry.summaries : EMPTY),
      subscribe: (listener: () => void) => {
        entry.listeners.add(listener);
        if (!entry.unsubscribe) {
          let subscribed = true;
          const off = subscribeTurnChangeSetUpdated(sessionId, ({ summary }) => {
            if (!subscribed || !current()) return;
            if (entry.pending) entry.updates.set(summary.id, summary);
            publish(entry, [...entry.summaries.filter((item) => item.id !== summary.id), summary]);
          });
          entry.unsubscribe = () => {
            subscribed = false;
            off();
          };
        }
        if (!entry.pending && current()) {
          entry.updates.clear();
          const generation = ++entry.generation;
          entry.pending = window.electronAPI.maker
            .listTurnChangeSets(sessionId)
            .then((summaries) => {
              if (!current() || generation !== entry.generation) return;
              // Only pushes received during this request override the response. Old cached
              // summaries must not resurrect deleted cards or an outdated undo/reapply state.
              const merged = new Map(summaries.map((item) => [item.id, item]));
              for (const [id, summary] of entry.updates) merged.set(id, summary);
              publish(entry, [...merged.values()]);
            })
            .catch(() => {
              // A failed refresh keeps the last successful snapshot visible.
            })
            .finally(() => {
              if (generation !== entry.generation) return;
              entry.pending = null;
              entry.updates.clear();
            });
        }
        return () => {
          entry.listeners.delete(listener);
          if (entry.listeners.size === 0) {
            entry.unsubscribe?.();
            entry.unsubscribe = null;
            // Once push observation stops, an in-flight list is no longer a safe
            // baseline for a later mount. Late replies must not overwrite it.
            entry.generation += 1;
            entry.pending = null;
            entry.updates.clear();
          }
        };
      },
    };
  }, [enabled, sessionId, workingDir, remoteHostId, owner]);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, () => EMPTY);
}
