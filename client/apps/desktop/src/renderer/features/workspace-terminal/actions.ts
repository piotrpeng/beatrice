/**
 * 工作区终端的读写入口 —— 页签组、面板体、快捷键三处共用。
 *
 * 抽出来的原因：终端上提到宿主页签行之后，**同一份 bucket** 要同时喂给三处
 * （顶条上的页签、内容区的渲染体、下拉浮层），任何一处自己 `useSyncExternalStore`
 * 都得重复一遍「解析工作区键 → 订阅 → 首次 hydrate」。更要紧的是新增/关闭/激活这些
 * 写操作带着一串成对动作（关行 + 收 PDY/xterm、新建 + 激活），散在各处迟早漏一处。
 */

import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';

import { createLogger } from '@/lib/logger';
import { resolveTerminalWorkspace, type TerminalWorkspace } from '../../../shared/terminalWorkspace';
import { hideTerminal, isTerminalDockBottomOpen, showTerminal } from './useTerminalDock';
import {
  addTerminal,
  closeTerminal,
  ensureHydrated,
  getBucket,
  setActiveTerminal,
  subscribe,
  type WorkspaceTerminalBucket,
} from './store';
import { disposeTerminalResources } from './disposeTerminal';

const log = createLogger('workspaceTerminal.actions');

export interface UseWorkspaceTerminalResult {
  /** 本会话的工作区；算不出（本机路径 / 未解析）时为 null。 */
  workspace: TerminalWorkspace | null;
  /** 工作区键，等于 `workspace?.key ?? null`。 */
  workspaceKey: string | null;
  bucket: WorkspaceTerminalBucket;
}

/** 订阅某个 workdir 对应工作区的终端列表，并在首次访问时拉一次。 */
export function useWorkspaceTerminalBucket(workdir: string): UseWorkspaceTerminalResult {
  const workspace = useMemo(() => resolveTerminalWorkspace(workdir), [workdir]);
  const workspaceKey = workspace?.key ?? null;

  const subscribeBucket = useCallback(
    (onChange: () => void) =>
      subscribe((changed) => {
        if (changed === workspaceKey) onChange();
      }),
    [workspaceKey],
  );
  const getSnapshot = useCallback(() => getBucket(workspaceKey), [workspaceKey]);
  const bucket = useSyncExternalStore(subscribeBucket, getSnapshot);

  useEffect(() => {
    if (!workspaceKey) return;
    void ensureHydrated(workspaceKey).catch((err) => {
      log.error('terminal hydrate failed', { workspaceKey, err });
    });
    // bucket.hydrated 入依赖:换 AWB 账号时 store 会清空 cache 把它拨回 false
    // （身份变化 → 逐 key notify），这里要跟着重新拉一次；已 hydrated 时
    // ensureHydrated 内部命中 cache 直接返回，不会多打 IPC。
  }, [workspaceKey, bucket.hydrated]);

  return { workspace, workspaceKey, bucket };
}

/** 新建一条并激活它。 */
export async function createTerminal(workspaceKey: string): Promise<void> {
  try {
    await addTerminal(workspaceKey);
  } catch (err) {
    log.error('create terminal failed', { workspaceKey, err });
    throw err;
  }
}

/**
 * 确保工作区里至少有一条终端，并返回它的 id。
 *
 * 「打开终端」的入口（快捷键 / 空状态按钮 / 顶条菜单）都走这里：工作区已有终端时
 * 只是把它显示出来，不重复新建 —— 用户要的是"看到终端"，不是"再来一条"。已经
 * hydrate 过的 bucket 直接判空，不必再等 IPC。
 */
export async function ensureTerminal(workspaceKey: string): Promise<string | null> {
  await ensureHydrated(workspaceKey);
  const bucket = getBucket(workspaceKey);
  const existing = bucket.activeTabId ?? bucket.tabs[0]?.id ?? null;
  if (existing) return existing;
  const tab = await addTerminal(workspaceKey);
  return tab.id;
}

/**
 * 关掉一条终端：先删行（失败会回滚，此时绝不能杀 PTY），再从行删除成功后收资源
 * （main 侧 PTY + renderer 侧 xterm）。顺序反了会让删除失败后留下一条"点开就退出"
 * 的死终端 —— 行还在，但 shell 已经被杀了。
 */
export async function closeTerminalAndDispose(workspaceKey: string, tabId: string): Promise<void> {
  try {
    await closeTerminal(workspaceKey, tabId);
  } catch (err) {
    log.error('close terminal failed', { workspaceKey, tabId, err });
    return;
  }
  disposeTerminalResources(tabId);
  // 最后一条终端关掉后，把还开着的底部横条一并收起：页签行整段消失，但面板体
  // 还挂在原处 —— 留一块纯空白的半屏（用户实测）。右栏不用动：它的内容区本来就
  // 要求列表非空（RightSidebarShell 的 terminalOwnsContent），关完自动还给 RSB 页签。
  if (getBucket(workspaceKey).tabs.length === 0 && isTerminalDockBottomOpen()) {
    hideTerminal();
  }
}

/** 激活一条终端。切换是纯 UI 动作，失败只记日志。 */
export function activateTerminal(workspaceKey: string, tabId: string): void {
  void setActiveTerminal(workspaceKey, tabId).catch((err) => {
    log.error('activate terminal failed', { workspaceKey, tabId, err });
  });
}

/**
 * 本 renderer 里侧栏宿主当前的工作目录。
 *
 * 右侧栏可能被弹成独立子窗口，那时终端的容器在**那个** renderer 里；main 推来的
 * `open-terminal` 命令由被路由到的窗口执行，而命令本身只带 sessionId、不带 workdir
 * （workdir 只有各 renderer 的宿主自己知道）。所以宿主挂载时把 workdir 登记到这里，
 * 命令落地时读同一份 —— 保证"在哪个窗口开的终端就落在哪个窗口的工作区"。
 */
let activeHostWorkdir: string | null = null;

export function setTerminalHostWorkdir(workdir: string): void {
  activeHostWorkdir = workdir;
}

/**
 * 「打开终端」—— 所有入口的收口（快捷键、空状态按钮、顶条菜单、main 推来的命令）。
 *
 * 语义是"让我看到终端"，不是"再来一条"：工作区没有终端才建，有就切过去。返回
 * false 表示这个 renderer 里当前没有可归的载工作区（本机路径 / 未解析），调用方
 * 不必再做什么。
 */
export async function openTerminalInHost(): Promise<boolean> {
  const workdir = activeHostWorkdir;
  const workspace = resolveTerminalWorkspace(workdir);
  if (!workspace) {
    log.warn('open terminal ignored: no workspace', { workdir });
    return false;
  }
  showTerminal();
  await ensureTerminal(workspace.key);
  return true;
}
