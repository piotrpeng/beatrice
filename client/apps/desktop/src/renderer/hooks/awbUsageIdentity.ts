import { useSyncExternalStore } from 'react';
import { isAwbProductModeEnabled } from '../../shared/awbProductMode';

// 两个引擎的额度都属于 operator + node；健康状态、工作区广播和续票不改变归属。
let identity: string | undefined;
let generation = 0;
let bound = false;
let broadcasts = 0;
const listeners = new Set<() => void>();

function update(snapshot: unknown): void {
  const value = snapshot as { configured?: boolean; operator?: string | null; nodeId?: string | null } | null;
  const next = value?.configured
    ? JSON.stringify([value.operator ?? null, value.nodeId ?? null])
    : '';
  if (identity === next) return;
  identity = next;
  generation += 1;
  for (const listener of [...listeners]) listener();
}

function ensureStarted(): void {
  if (!isAwbProductModeEnabled()) return;
  const api = window.electronAPI?.awb;
  if (bound || !api?.onChanged) return;
  bound = true;
  api.onChanged((snapshot) => {
    broadcasts += 1;
    update(snapshot);
  });
  const startedAt = broadcasts;
  void api.get().then((snapshot) => {
    // 初始化请求不能覆盖其间收到的迁移 / 登出广播。
    if (broadcasts === startedAt) update(snapshot);
  }).catch(() => { /* 暂时读不到身份不代表换了节点。 */ });
}

export function getAwbUsageGeneration(): number {
  return generation;
}

export function isAwbUsageConfigured(): boolean {
  return Boolean(identity);
}

export function watchAwbUsageIdentity(listener: () => void): () => void {
  listeners.add(listener);
  ensureStarted();
  return () => { listeners.delete(listener); };
}

const noopSubscribe = () => () => {};
const zeroGeneration = () => 0;

export function useAwbUsageGeneration(enabled: boolean): number {
  return useSyncExternalStore(
    enabled ? watchAwbUsageIdentity : noopSubscribe,
    enabled ? getAwbUsageGeneration : zeroGeneration,
    zeroGeneration,
  );
}
