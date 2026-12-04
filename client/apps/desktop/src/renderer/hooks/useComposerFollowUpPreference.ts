// Modified by the Kwork project.
import { useSyncExternalStore } from 'react';

export type ComposerFollowUpBehavior = 'queue' | 'steer';

const STORAGE_KEY = 'chat.followUpBehavior';
const listeners = new Set<() => void>();
let inMemory: ComposerFollowUpBehavior | undefined;

function read(): ComposerFollowUpBehavior {
  if (inMemory !== undefined) return inMemory;
  try {
    return localStorage.getItem(STORAGE_KEY) === 'steer' ? 'steer' : 'queue';
  } catch {
    return 'queue';
  }
}

function notify(): void {
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent): void {
  if (event.key !== STORAGE_KEY) return;
  inMemory = undefined;
  notify();
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) window.addEventListener('storage', onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener('storage', onStorage);
  };
}

function setPreference(value: ComposerFollowUpBehavior): void {
  inMemory = value;
  try {
    if (value === 'queue') localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, value);
  } catch {
    // Apply the preference in this window even when persistence is unavailable.
  }
  notify();
}

export function useComposerFollowUpPreference() {
  return {
    preference: useSyncExternalStore(subscribe, read, () => 'queue' as const),
    setPreference,
  };
}
