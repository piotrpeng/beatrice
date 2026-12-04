// Modified by the Kwork project.
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { normalizeWorkerCreationSelection, type WorkerCreationSelection } from '../../shared/workerCreationSelection';
import type { Effort } from '@/lib/userPreferences.types';

import {
  DEFAULT_ORCA_WORKER_PERMISSION_MODE,
  resolveOrcaWorkerPermissionMode,
  type OrcaWorkerPermissionMode,
} from '../../shared/orca-worker-permission-mode';

const STORAGE_KEY = 'workerCreationPrefs';
const CHANGE_EVENT = 'cindy:worker-creation-prefs-changed';

export type WorkerAgentKind = 'codex' | 'claude-code';

export interface WorkerAgentPrefs {
  model: string;
  effort: Effort;
  fast: boolean;
  /** 上次显式选定的模型来源；null = 未显式选择，跟随默认路由解析。 */
  providerId: string | null;
}

export interface WorkerCreationPrefs {
  lastAgent: WorkerAgentKind;
  modelSelectionByHost: Record<string, WorkerCreationSelection>;
  codex: WorkerAgentPrefs;
  'claude-code': WorkerAgentPrefs;
  /** 新 Worker 的默认权限；UI 与 Orca tool 共用。 */
  workerPermissionMode: OrcaWorkerPermissionMode;
}

export const DEFAULT_WORKER_CREATION_PREFS: WorkerCreationPrefs = {
  lastAgent: 'codex',
  modelSelectionByHost: {},
  codex: { model: 'codex/gpt-5.5', effort: 'high', fast: false, providerId: null },
  'claude-code': { model: 'claude-opus-4-7', effort: 'high', fast: false, providerId: null },
  workerPermissionMode: DEFAULT_ORCA_WORKER_PERMISSION_MODE,
};

function defaultPrefs(): WorkerCreationPrefs {
  return {
    ...DEFAULT_WORKER_CREATION_PREFS,
    codex: { ...DEFAULT_WORKER_CREATION_PREFS.codex },
    'claude-code': { ...DEFAULT_WORKER_CREATION_PREFS['claude-code'] },
  };
}

export function readWorkerCreationPrefs(): WorkerCreationPrefs {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultPrefs();
    const parsed = JSON.parse(raw) as Partial<WorkerCreationPrefs>;
    const agentPrefs = (agent: WorkerAgentKind): WorkerAgentPrefs => {
      const fallback = DEFAULT_WORKER_CREATION_PREFS[agent];
      const value = parsed[agent];
      return {
        ...fallback,
        ...(value ?? {}),
        fast: value?.fast === true,
        providerId:
          typeof value?.providerId === 'string' && value.providerId.trim()
            ? value.providerId.trim()
            : null,
      };
    };
    return {
      lastAgent:
        parsed.lastAgent === 'claude-code' ? 'claude-code' : 'codex',
      modelSelectionByHost: normalizeSelections(parsed.modelSelectionByHost),
      codex: agentPrefs('codex'),
      'claude-code': agentPrefs('claude-code'),
      workerPermissionMode: resolveOrcaWorkerPermissionMode(parsed.workerPermissionMode),
    };
  } catch {
    return defaultPrefs();
  }
}

function normalizeSelections(raw: unknown): Record<string, WorkerCreationSelection> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).flatMap(([key, value]) => {
    const selection = normalizeWorkerCreationSelection(value);
    return selection ? [[key, selection]] : [];
  }));
}

export function workerSelectionScope(owner: string | null, host: string | undefined): string {
  return JSON.stringify([owner, host ?? 'local']);
}

export function readLocalWorkerCreationSelection(owner: string | null): WorkerCreationSelection | null {
  const selection = readWorkerCreationPrefs().modelSelectionByHost[workerSelectionScope(owner, undefined)];
  return selection?.agentDeviceId === null ? selection : null;
}

export function currentWorkerSelectionScope(host?: string): string {
  return workerSelectionScope(getDataOwnerGeneration().dataOwnerId, host);
}

export function writeWorkerCreationPrefs(prefs: WorkerCreationPrefs): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
    window.dispatchEvent(new Event(CHANGE_EVENT));
  } catch {
    // localStorage 在受限上下文中可能不可用；偏好保存是 best-effort。
  }
}

export function setWorkerPermissionModePreference(mode: OrcaWorkerPermissionMode): void {
  const prefs = readWorkerCreationPrefs();
  if (prefs.workerPermissionMode === mode) return;
  writeWorkerCreationPrefs({ ...prefs, workerPermissionMode: mode });
}

export function subscribeWorkerCreationPrefs(listener: () => void): () => void {
  const onCustomChange = () => listener();
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === STORAGE_KEY) listener();
  };
  window.addEventListener(CHANGE_EVENT, onCustomChange);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onCustomChange);
    window.removeEventListener('storage', onStorage);
  };
}
