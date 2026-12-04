/**
 * useAwbWorkspaceProjects — product-mode project picker source.
 *
 * AWB workspaces live on Kwork Server (`workspace_list`) and are identified
 * as `awb://<name>` + remoteHostId=`awb`. They are intentionally excluded from
 * local `recent_workdirs` (no host column yet), so the create-page project
 * dropdown must list them from Server instead of the local recent table.
 */

import { useEffect, useMemo, useRef, useState } from 'react';

import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import { AWB_REMOTE_HOST_ID } from '../../shared/awbProfile';
import { awbRequireRemoteWorkspace } from '../../shared/awbProductMode';
import { sshScratchWorkspaceNames } from '@/hooks/useKnownAwbProjects';

const log = createLogger('useAwbWorkspaceProjects');

export type AwbWorkspaceProjectsStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface AwbWorkspaceProjectOption extends FolderPickerOption {
  /** Always true for rows from this hook — selection must bind remoteHostId=awb. */
  awbWorkspace: true;
}

export function parseAwbWorkspaceListResult(
  result: unknown,
  /** `ssh://` 项目的 scratch 工作区是管道,不是用户建的项目 —— 见 useKnownAwbProjects。 */
  hidden: ReadonlySet<string> = new Set(),
): string[] {
  const body =
    result && typeof result === 'object' && 'result' in (result as object)
      ? (result as { result?: unknown }).result
      : result;
  const workspaces =
    body && typeof body === 'object' && 'workspaces' in (body as object)
      ? (body as { workspaces?: unknown }).workspaces
      : null;
  if (!Array.isArray(workspaces)) return [];
  const names: string[] = [];
  const seen = new Set<string>();
  for (const row of workspaces) {
    const name =
      row && typeof row === 'object' && typeof (row as { name?: unknown }).name === 'string'
        ? (row as { name: string }).name.trim()
        : '';
    if (!name || seen.has(name) || hidden.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  // Stable UX: default first, then alpha.
  names.sort((a, b) => {
    if (a === 'default') return -1;
    if (b === 'default') return 1;
    return a.localeCompare(b);
  });
  return names;
}

export function toAwbWorkspaceProjectOptions(
  names: readonly string[],
): AwbWorkspaceProjectOption[] {
  return names.map((name) => {
    const path = `awb://${name}`;
    return {
      key: `awb:${name}`,
      path,
      name,
      description: path,
      awbWorkspace: true as const,
    };
  });
}

/** True when path is an AWB logical workdir (`awb://…`). */
export function isAwbWorkspacePath(path: string | null | undefined): boolean {
  if (!path) return false;
  const trimmed = path.trim();
  return trimmed.startsWith('awb://');
}

/**
 * 当前账号的 workspace_list 是唯一事实源：任何 AWB 会话的工作区不存在，就必须只读。
 */
export function isAwbForeignUserWorkspace(input: {
  workingDir: string | null | undefined;
  listedNames: readonly string[];
  listStatus: AwbWorkspaceProjectsStatus;
}): boolean {
  if (input.listStatus !== 'ready') return false;
  if (!isAwbWorkspacePath(input.workingDir)) return false;
  const raw = (input.workingDir ?? '').trim();
  const name = raw.startsWith('awb://')
    ? raw.slice('awb://'.length).replace(/^\/+/, '').split(/[/\\]/)[0] || ''
    : raw;
  if (!name) return false;
  return !input.listedNames.includes(name);
}

/**
 * 最近一次成功的列表,跨组件实例共享。
 *
 * 每个新挂载的实例本来都从 `idle` 开始、要等一次网络往返才 `ready`,等待期间调用方
 * 只能干等(典型是首条 `/learn` 这类桌面斜杠命令的派发闸)。列表按账号,同一时刻所有
 * 实例看到的本该是同一份,所以新实例直接用它起步,后台照常重拉覆盖。
 *
 * 快照仅在同一个账号会话内复用。
 */
let cachedWorkspaceNames: { owner: DataOwnerGeneration; names: string[] } | null = null;

/**
 * 刷新时机全部由事件驱动:导入本地文件夹(进度事件)、删除工作区与 learn 工作区
 * 建/删(main 的 `broadcastAwbWorkspaceChanged` 走 awb:changed)。列表按账号,与
 * 会话无关 —— 不要再加「切会话重拉一次」那种轮询,它没有对应的变化源。
 */
export function useAwbWorkspaceProjects(enabled = true): {
  projects: AwbWorkspaceProjectOption[];
  status: AwbWorkspaceProjectsStatus;
  error: string | null;
} {
  // Product mode is the only consumer that needs Server workspaces as the
  // primary project list; keep the hook no-op when disabled so non-product
  // builds never hit AWB RPC from the local recent-workdirs path.
  const productMode = awbRequireRemoteWorkspace();
  const active = enabled && productMode;

  const seeded = active && cachedWorkspaceNames && isDataOwnerGenerationCurrent(cachedWorkspaceNames.owner)
    ? cachedWorkspaceNames.names
    : null;
  const [names, setNames] = useState<string[]>(() => seeded ?? []);
  const [status, setStatus] = useState<AwbWorkspaceProjectsStatus>(() =>
    seeded ? 'ready' : 'idle',
  );
  const [error, setError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const requestIdRef = useRef(0);
  const hasRowsRef = useRef((seeded?.length ?? 0) > 0);

  useEffect(() => {
    if (!active) {
      setNames([]);
      setStatus('idle');
      setError(null);
      hasRowsRef.current = false;
      return undefined;
    }

    const requestId = ++requestIdRef.current;
    const owner = getDataOwnerGeneration();
    let cancelled = false;
    const isCurrent = () => !cancelled && requestId === requestIdRef.current
      && isDataOwnerGenerationCurrent(owner);
    // Soft loading: keep previous rows visible while refreshing.
    setStatus((prev) => (prev === 'ready' && hasRowsRef.current ? prev : 'loading'));
    setError(null);

    void (async () => {
      try {
        const api = window.electronAPI?.awb;
        if (!api?.rpc) {
          throw new Error('Cannot connect to the Kwork service');
        }
        const snap = await api.get();
        if (!isCurrent()) return;
        if (!snap?.configured) {
          cachedWorkspaceNames = { owner, names: [] };
          setNames([]);
          hasRowsRef.current = false;
          setStatus('ready');
          setError(null);
          return;
        }
        const [res, hosts] = await Promise.all([
          api.rpc('workspace_list', {}),
          // 拉不到就当没有 SSH 项目:scratch 工作区多露一行,好过整个下拉打不开。
          api.rpc('ssh_host_list', {}).catch(() => null),
        ]);
        if (!isCurrent()) return;
        const next = parseAwbWorkspaceListResult(res, sshScratchWorkspaceNames(hosts));
        cachedWorkspaceNames = { owner, names: next };
        setNames(next);
        hasRowsRef.current = next.length > 0;
        setStatus('ready');
        setError(null);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        log.warn('workspace_list failed', { err: msg });
        if (!isCurrent()) return;
        setNames([]);
        hasRowsRef.current = false;
        setStatus('error');
        setError(msg);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [active, retryNonce]);

  // Refresh after local import creates a new workspace (sidebar / settings).
  useEffect(() => {
    if (!active) return undefined;
    const api = window.electronAPI?.awb;
    if (!api?.onImportLocalFolderProgress) return undefined;
    return api.onImportLocalFolderProgress((payload) => {
      if (payload.phase === 'done') {
        setRetryNonce((n) => n + 1);
      }
    });
  }, [active]);

  // Profile import/clear 与 Server 侧工作区增删(learn 建/删、删除工作区)共用这条
  // 通道 —— main 的 broadcastAwbWorkspaceChanged 也走 awb:changed。
  useEffect(() => {
    if (!active) return undefined;
    const api = window.electronAPI?.awb;
    if (!api?.onChanged) return undefined;
    return api.onChanged(() => {
      // 登录 / 登出也走这条通道 —— 缓存可能属于上一个账号，先丢再重拉。
      cachedWorkspaceNames = null;
      setRetryNonce((n) => n + 1);
    });
  }, [active]);

  const projects = useMemo(() => toAwbWorkspaceProjectOptions(names), [names]);

  return { projects, status, error };
}

// Keep AWB_REMOTE_HOST_ID referenced so callers can pair path + host consistently.
void AWB_REMOTE_HOST_ID;
