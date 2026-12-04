import { useSyncExternalStore } from 'react';
import { IDLE_ARCHIVE_DAYS } from '../../shared/soloTaskPreferences';

type Preference = 'defaultProject' | 'idleArchiveDays';
const prefix = 'solo.taskPreferences.';
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent) {
  if (event.key === null || event.key.startsWith(prefix)) notify();
}

function subscribe(listener: () => void) {
  if (listeners.size === 0) window.addEventListener('storage', onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener('storage', onStorage);
  };
}

function key(owner: string, name: Preference) {
  return `${prefix}${encodeURIComponent(owner)}.${name}`;
}

function read(owner: string | null, name: Preference) {
  if (!owner) return '';
  try {
    return localStorage.getItem(key(owner, name)) ?? '';
  } catch {
    return '';
  }
}

function write(owner: string | null, name: Preference, value: string) {
  if (!owner) return;
  const storageKey = key(owner, name);
  if (value) localStorage.setItem(storageKey, value);
  else localStorage.removeItem(storageKey);
  notify();
}

export function useSoloTaskPreferences(owner: string | null) {
  const defaultProject = useSyncExternalStore(subscribe, () => read(owner, 'defaultProject'), () => '');
  const idleDays = useSyncExternalStore(subscribe, () => read(owner, 'idleArchiveDays'), () => '');
  const idleArchiveDays = IDLE_ARCHIVE_DAYS.find((days) => String(days) === idleDays) ?? null;
  return {
    defaultProject,
    idleArchiveDays,
    setDefaultProject: (path: string) => write(owner, 'defaultProject', path),
    setIdleArchiveDays: (days: string) => write(owner, 'idleArchiveDays', days),
  };
}
