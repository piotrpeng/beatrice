/**
 * 工作区终端的「停哪儿 / 显不显」—— 面板的宿主与显隐，全局一份。
 *
 * 三个值一起管，因为它们互相牵制（改一个会让另一个失去意义）：
 *   - `dock`    右栏还是底部横条。**持久化**在 main（`terminal-prefs.json`），
 *               内嵌 / 独立子窗口两个 renderer 看到同一份。
 *   - `showing` dock === 'sidebar' 时，右栏内容区当前是不是在显示终端。
 *   - `open`    dock === 'bottom' 时，底部横条是否展开。
 *
 * 两个视图态都不持久化 —— 重启后收起，需要时按快捷键或点入口展开。合并成一个
 * 模块级 store（而不是各自 useState）是因为读它的组件分散在不同子树：右栏顶条上的
 * 终端页签、底部横条、MainLayout 的快捷键。各自存一份会互相看不到对方刚做的切换
 * （典型现象：在底部点右键「移到右侧栏」，右栏那边不出现）。
 *
 * 切换只改偏好，**不碰 PTY**：终端归工作区，换宿主只是把它挂到另一棵树，xterm
 * 实例与远端 shell 都活着（见 TerminalDockHost）。同理显隐只控制可见性，收起后
 * 终端照常在跑。
 */

import { useEffect, useState } from 'react';

import { createLogger } from '@/lib/logger';
import type { TerminalDock } from '../../../shared/terminal-bridge';

const log = createLogger('workspaceTerminal.dock');

/** 与 main 侧 `terminalPrefsStore` 的缺省一致：底部。 */
const DEFAULT_DOCK: TerminalDock = 'bottom';

interface DockState {
  dock: TerminalDock;
  /** dock === 'sidebar' 时有效：右栏内容区是否在显示终端。 */
  showing: boolean;
  /** dock === 'bottom' 时有效：底部横条是否展开。 */
  open: boolean;
}

let state: DockState = { dock: DEFAULT_DOCK, showing: false, open: false };
let hydration: Promise<void> | null = null;
const listeners = new Set<(next: DockState) => void>();

function emit(next: Partial<DockState>): void {
  const merged = { ...state, ...next };
  if (
    merged.dock === state.dock &&
    merged.open === state.open &&
    merged.showing === state.showing
  ) {
    return;
  }
  state = merged;
  for (const listener of listeners) listener(state);
}

function hydrateOnce(): Promise<void> {
  if (hydration) return hydration;
  hydration = (async () => {
    try {
      const raw = await window.electronAPI?.terminal?.getDock?.();
      if (raw === 'sidebar' || raw === 'bottom') emit({ dock: raw });
    } catch (err) {
      // 读不到就用缺省值（右栏），功能不受影响。置回 null 让下次挂载再试一次。
      log.warn('read terminal dock failed', { err });
      hydration = null;
    }
  })();
  return hydration;
}

export interface TerminalDockControls extends DockState {
  /** 当前停靠位置上，终端是不是真的在屏幕上（两个视图态的合并读法）。 */
  visible: boolean;
  setDock: (next: TerminalDock) => void;
  /** 在当前停靠位置显示终端（底部 = 展开横条）。 */
  show: () => void;
  /** 收起当前停靠位置的面板 —— 只收面板，**不关终端**。 */
  hide: () => void;
  /** 显隐取反（快捷键用：同一个键开、同一个键收）。 */
  toggle: () => void;
}

/**
 * 模块级动作 —— 给**不在 React 树里**的调用方用（main 推来的 `open-terminal`
 * 命令经 executeSidebarCommand 落地，那条路没有 hook 上下文）。hook 内部转发到
 * 这几个函数，两条路改的是同一份 state。
 */
export function setTerminalDock(next: TerminalDock): void {
  // 换宿主时顺带把显隐摆正：移到哪一边就在哪一边显示。不这么做的话，用户点了
  // 「移到底部」却什么都没发生（底部横条默认收起，还得再按一次快捷键），或者
  // 移回右栏后右栏仍停在别的页签上、找不到终端。
  emit(
    next === 'bottom'
      ? { dock: 'bottom', showing: false, open: true }
      : { dock: 'sidebar', showing: true, open: false },
  );
  void window.electronAPI?.terminal?.setDock?.(next)?.catch((err: unknown) => {
    log.warn('persist terminal dock failed', { next, err });
  });
}

export function showTerminal(): void {
  emit(state.dock === 'bottom' ? { open: true } : { showing: true });
}

export function hideTerminal(): void {
  emit(state.dock === 'bottom' ? { open: false } : { showing: false });
}

/**
 * 让右栏内容区改回显示 RSB 页签：终端停靠在右栏且正占着内容区时把它收起（不关终端）。
 * 「在侧边栏文件浏览器中打开」这类命令激活了某个 RSB 页签后调用，不然页签切过去了，
 * 内容区仍被终端盖着，用户什么也看不到。停靠在底部时终端不占右栏，不动。
 */
export function yieldSidebarToTabs(): void {
  if (state.dock === 'sidebar' && state.showing) emit({ showing: false });
}

/**
 * 非 React 调用方读「底部横条当下是否展开」—— 收尾类动作（关掉最后一条终端）
 * 需要先看一眼再决定收不收，走 hook 拿不到。
 */
export function isTerminalDockBottomOpen(): boolean {
  return state.dock === 'bottom' && state.open;
}

export function toggleTerminal(): void {
  emit(state.dock === 'bottom' ? { open: !state.open } : { showing: !state.showing });
}

export function useTerminalDock(): TerminalDockControls {
  const [local, setLocal] = useState<DockState>(state);

  useEffect(() => {
    const listener = (next: DockState) => setLocal(next);
    listeners.add(listener);
    // 订阅后对齐一次：挂载期间别的组件可能已经改过值。
    setLocal(state);
    void hydrateOnce();
    return () => {
      listeners.delete(listener);
    };
  }, []);

  const isBottom = local.dock === 'bottom';

  return {
    ...local,
    visible: isBottom ? local.open : local.showing,
    setDock: setTerminalDock,
    show: showTerminal,
    hide: hideTerminal,
    toggle: toggleTerminal,
  };
}

/** 测试用：复位模块级状态。 */
export function __resetTerminalDockForTesting(): void {
  state = { dock: DEFAULT_DOCK, showing: false, open: false };
  hydration = null;
  listeners.clear();
}
