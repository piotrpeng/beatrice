/**
 * useGitDecorations — AWB file-tree git status map + ignored path set.
 *
 * 状态本体在模块级共享 store(gitDecorationsStore):同一 `workdir + host 通道`
 * 的多个 consumer(doc 模式 sidebar + 多个 RSB file-browser tab)只发一组
 * gitStatus / gitCheckIgnore RPC、只挂一次 watch 订阅与 15s 轮询。本 hook 只
 * 负责 refcount 生命周期、listed 路径喂送与 useSyncExternalStore 订阅。
 *
 * - status:singleflight + 结构等价去重,结果不变时快照引用不换(下游
 *   useMemo / memo(FileTreeRow) 不失效)。
 * - ignore:按路径 key 增量缓存,只在新路径出现时查增量 —— 树刷新 / 轮询 /
 *   手动刷新在路径集合不变时零 check-ignore 查询。
 * - changesOnly 是 per-workdir UI 偏好,留在本 hook(localStorage),不进共享
 *   store —— 不同 consumer 各自切换不互相覆盖。
 */

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { isAwbRemoteHostId } from '../../../../../shared/awbProfile';
import { loadGitChangesOnly, saveGitChangesOnly } from '../lib/gitChangesOnlyStore';
import type { GitDecorationKind } from '../lib/gitDecorations';
import {
  consumeGitDecorationStore,
  type GitDecorationSnapshot,
  type GitDecorationStoreHandle,
} from '../lib/gitDecorationsStore';
import type { DirEntry } from './useFileTree';

export interface UseGitDecorationsOptions {
  workdir: string;
  remoteHostId?: string | null;
  deviceId?: string | null;
  entries?: ReadonlyMap<string, readonly DirEntry[]>;
}

export interface UseGitDecorationsReturn {
  enabled: boolean;
  isGitRepo: boolean;
  statusByPath: ReadonlyMap<string, GitDecorationKind>;
  folderKinds: ReadonlyMap<string, GitDecorationKind>;
  ignoredPathSet: ReadonlySet<string>;
  /** 「有 dirty 后代」祖先集合(status 刷新时预计算,行渲染 O(1) 询问)。 */
  dirtyAncestors: ReadonlySet<string>;
  hasChanges: boolean;
  truncated: boolean;
  changesOnly: boolean;
  setChangesOnly: (value: boolean) => void;
  refresh: () => Promise<void>;
}

const EMPTY_STATUS_MAP: ReadonlyMap<string, GitDecorationKind> = new Map();
const EMPTY_IGNORED_SET: ReadonlySet<string> = new Set();

export function useGitDecorations({
  workdir,
  remoteHostId = null,
  deviceId = null,
  entries,
}: UseGitDecorationsOptions): UseGitDecorationsReturn {
  const enabled = Boolean(workdir) && isAwbRemoteHostId(remoteHostId) && !deviceId;

  // store 按 (workdir, remoteHostId, deviceId) 共享;enabled=false(SSH /
  // device-link / 无 workdir)时不建 store、不发 RPC、不订阅。
  const store = useMemo<GitDecorationStoreHandle | null>(
    () => (enabled ? consumeGitDecorationStore({ workdir, remoteHostId, deviceId }) : null),
    [deviceId, enabled, remoteHostId, workdir],
  );

  // refcount 生命周期:首个 consumer 建 store,最后一个卸载时拆订阅清定时器。
  useEffect(() => {
    if (!store) return;
    store.retain();
    return () => store.release();
  }, [store]);

  // listed 路径喂送:entries 引用变化时 diff 出新增路径,才发 check-ignore 增查。
  // 依赖 entries 引用而非 listedKey 字符串 —— 引用相同时 store 内部按引用记账,
  // 零成本;引用变了但路径集合没变时,增量查询为空(pending 为空直接 return)。
  useEffect(() => {
    if (!store || !entries) return;
    store.setListedPaths(entries);
    return () => store.clearListedPaths(entries);
  }, [entries, store]);

  const snapshot: GitDecorationSnapshot | null = useSyncExternalStore(
    useCallback((cb: () => void) => store?.subscribe(cb) ?? (() => {}), [store]),
    () => store?.getSnapshot() ?? null,
    () => store?.getSnapshot() ?? null,
  );

  const [changesOnly, setChangesOnlyState] = useState(() =>
    enabled ? loadGitChangesOnly(workdir) : false,
  );

  // workdir 切换 → 重读该 workdir 的偏好。
  useEffect(() => {
    setChangesOnlyState(enabled ? loadGitChangesOnly(workdir) : false);
  }, [enabled, workdir]);

  const setChangesOnly = useCallback(
    (value: boolean) => {
      setChangesOnlyState(value);
      if (workdir) saveGitChangesOnly(workdir, value);
    },
    [workdir],
  );

  const refresh = useCallback(async () => {
    if (!store) return;
    await store.refresh();
  }, [store]);

  const statusByPath = snapshot?.statusByPath ?? EMPTY_STATUS_MAP;
  const folderKinds = snapshot?.folderKinds ?? EMPTY_STATUS_MAP;
  const ignoredPathSet = snapshot?.ignoredPathSet ?? EMPTY_IGNORED_SET;
  const dirtyAncestors = snapshot?.dirtyAncestors ?? EMPTY_IGNORED_SET;

  return {
    enabled,
    isGitRepo: snapshot?.isGitRepo ?? false,
    statusByPath,
    folderKinds,
    ignoredPathSet,
    dirtyAncestors,
    hasChanges: statusByPath.size > 0,
    truncated: snapshot?.truncated ?? false,
    changesOnly: enabled && snapshot?.isGitRepo ? changesOnly : false,
    setChangesOnly,
    refresh,
  };
}
