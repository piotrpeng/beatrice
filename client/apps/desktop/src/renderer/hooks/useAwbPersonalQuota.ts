import { useSyncExternalStore } from 'react';
import { subscribeAwbUsageChanges } from './awbUsageEvents';
import {
  getAwbUsageGeneration,
  isAwbUsageConfigured,
  watchAwbUsageIdentity,
} from './awbUsageIdentity';

export interface AwbPersonalQuotaWindow {
  used: number;
  limit: number;
  utilization: number;
  resetsAt: number | null;
}

const RESET_RETRY_MS = 5_000;
const RESET_RETRY_WINDOW_MS = 60_000;
const listeners = new Set<() => void>();
let snapshot: AwbPersonalQuotaWindow | null = null;
let watchingEvents = false;
let reading = false;
const emptyStatus = { failed: false, refreshing: false };
let status = emptyStatus;
let readStartedAt = -Infinity;
let nextReadAt = 0;
let retries = 0;
let unsubscribeChanges: (() => void) | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

function getSnapshot(): AwbPersonalQuotaWindow | null {
  return snapshot;
}

function getEmptySnapshot(): null {
  return null;
}

function publish(next: AwbPersonalQuotaWindow | null): void {
  snapshot = next;
  for (const listener of listeners) listener();
}

function setReadStatus(failed: boolean, refreshing: boolean): void {
  if (status.failed === failed && status.refreshing === refreshing) return;
  status = { failed, refreshing };
  for (const listener of listeners) listener();
}

function parseStatus(raw: unknown): AwbPersonalQuotaWindow | null {
  const { limit, used, resetsAt } = raw as Partial<AwbPersonalQuotaWindow>;
  if (limit === null) return null;
  if (
    typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0 ||
    typeof used !== 'number' || !Number.isFinite(used) || used < 0 ||
    (resetsAt !== null && (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt) || resetsAt <= 0))
  ) {
    throw new Error('Invalid personal quota status');
  }
  return { limit, used, resetsAt, utilization: used / limit * 100 };
}

function scheduleRead(): void {
  clearTimeout(timer);
  if (
    reading || listeners.size === 0 || !isAwbUsageConfigured() ||
    document.visibilityState === 'hidden'
  ) return;
  const resetAt = (snapshot?.resetsAt ?? 0) * 1000;
  // 过点后仍拿到旧档，或查询失败时，在有限时间里再确认几次。
  const resetReadAt = readStartedAt < resetAt ? resetAt : readStartedAt + RESET_RETRY_MS;
  const resetDeadline = resetAt > 0 && resetReadAt <= resetAt + RESET_RETRY_WINDOW_MS
    ? resetReadAt
    : Infinity;
  const dueAt = Math.min(nextReadAt, resetDeadline);
  if (!Number.isFinite(dueAt)) return;
  const delay = dueAt - Date.now();
  if (delay > 0) {
    timer = setTimeout(scheduleRead, delay);
  } else {
    void readQuota();
  }
}

async function readQuota(): Promise<void> {
  const owner = getAwbUsageGeneration();
  reading = true;
  setReadStatus(status.failed, true);
  readStartedAt = Date.now();
  nextReadAt = Infinity;
  try {
    const response = await window.electronAPI.awb.rpc('quota_status', {});
    if (owner === getAwbUsageGeneration()) {
      publish(parseStatus(response.result));
      retries = 0;
      setReadStatus(false, false);
    }
  } catch {
    if (owner === getAwbUsageGeneration()) {
      setReadStatus(true, false);
      if (retries++ < 3) nextReadAt = Math.min(nextReadAt, Date.now() + RESET_RETRY_MS * retries);
    }
  } finally {
    if (owner === getAwbUsageGeneration()) {
      reading = false;
      scheduleRead();
    }
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!watchingEvents) {
    watchingEvents = true;
    watchAwbUsageIdentity(() => {
      reading = false;
      readStartedAt = -Infinity;
      nextReadAt = 0;
      retries = 0;
      setReadStatus(false, false);
      publish(null);
      scheduleRead();
    });
  }
  if (listeners.size === 1) {
    unsubscribeChanges = subscribeAwbUsageChanges(
      ['personal_usage:changed', 'personal_quota:changed'], retryAwbPersonalQuota,
    );
    retryAwbPersonalQuota();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      unsubscribeChanges?.();
      unsubscribeChanges = undefined;
      clearTimeout(timer);
    }
  };
}

const subscribeDisabled = () => () => {};

/** 侧栏和会话底栏共用节点账本，按当前登录账号和节点隔离。 */
export function useAwbPersonalQuota(enabled: boolean): AwbPersonalQuotaWindow | null {
  return useSyncExternalStore(
    enabled ? subscribe : subscribeDisabled,
    enabled ? getSnapshot : getEmptySnapshot,
    getEmptySnapshot,
  );
}


export function useAwbPersonalQuotaStatus(enabled: boolean): typeof emptyStatus {
  return useSyncExternalStore(
    enabled ? subscribe : subscribeDisabled,
    () => enabled ? status : emptyStatus,
    () => emptyStatus,
  );
}

export function retryAwbPersonalQuota(): void {
  nextReadAt = Date.now();
  if (!reading) retries = 0;
  scheduleRead();
}
