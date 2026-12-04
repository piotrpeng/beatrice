// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { Profiler } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// react-i18next 走 key 透传（仓库同款）。
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

// xterm 面板与 PTY 动作都不属于本用例的关注面（TerminalDockHost.test.tsx 同款 mock）。
vi.mock('../WorkspaceTerminalPanel', () => ({ WorkspaceTerminalPanel: () => null }));
vi.mock('../WorkspaceTerminalTabs', () => ({ WorkspaceTerminalTabs: () => null }));
// 页签总览浮层（portal + rAF 定位循环）不是本用例的关注面。
vi.mock('../../right-sidebar/TabOverview', () => ({
  SidebarTabOverview: () => null,
}));

import { TerminalDockHost } from '../TerminalDockHost';
import { __setBucketForTesting } from '../store';
import { __resetTerminalDockForTesting, showTerminal } from '../useTerminalDock';

// 横条只在能解析成终端工作区的 workdir 下渲染（AWB 工作区）；本机绝对路径不挂终端。
const WORKDIR = 'awb://drag-ws';

/**
 * 底部横条拖高 —— E11c。
 *
 * 旧实现在 onPointerDown 闭包里对每条 pointermove 直接 setHeight：一次拖拽每条
 * move 都重渲染整个宿主（页签行 + xterm 内容区同帧陪跑），且卸载/中断不清理。
 * 目标口径：
 *   1. 拖拽期间 move 只记 latest pointer + 排一个 rAF —— 每帧最多一次布局更新，
 *      同帧 N 条 move 只提交一次（提交的是最新位置）；
 *   2. pointerup 同步提交最终值 —— 尾巴不等 rAF（拖完立刻收起时那一帧可能永远
 *      不来，rAF 里留尾巴就是丢最后位置）；
 *   3. rAF 只挂一个（后续 move 不重复排），结束/中断/卸载全部 cancel + 移除监听。
 *
 * 高度语义不变：从拖拽起点**绝对**计算（startHeight − clientY 位移），不逐帧累加；
 * 最小高度仍由渲染处夹取。
 */

const DOCK = { min: 120, initial: 280 };

/** 假 rAF：不进主循环，手动 flush。每帧只消化当帧队列；回调里的 setState 用 act 包住同步落。 */
let pendingRafCallbacks: Array<(time: number) => void>;
function flushRafFrames(frames: number): void {
  for (let i = 0; i < frames; i += 1) {
    const queue = pendingRafCallbacks;
    pendingRafCallbacks = [];
    if (queue.length === 0) return;
    act(() => {
      for (const callback of queue) callback(0);
    });
  }
}

function firePointer(
  type: 'pointermove' | 'pointerup',
  clientY: number,
  target: Document | Element = document,
): void {
  act(() => {
    target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientY }));
  });
}

function pointerDown(el: Element, clientY: number): void {
  act(() => {
    el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientY }));
  });
}

function getSeparator(container: HTMLElement): HTMLElement {
  const grab = container.querySelector('[role="separator"]');
  expect(grab).not.toBeNull();
  return grab as HTMLElement;
}

function getDockHeight(container: HTMLElement): string {
  const dock = container.querySelector('[data-testid="terminal-dock-bottom"]') as HTMLElement;
  expect(dock).not.toBeNull();
  return dock.style.height;
}

/** 挂上 Profiler，返回「从现在起子树重渲染了几次」的读数。 */
function renderWithCommitCounter() {
  let commits = 0;
  const view = render(
    <Profiler id="dock" onRender={() => { commits += 1; }}>
      <TerminalDockHost workdir={WORKDIR} remoteHostId={null} />
    </Profiler>,
  );
  return { view, commitsSince: () => commits };
}

beforeEach(() => {
  // 横条需要至少一个已 hydrated 的页签，否则整块不渲染（TerminalDockHost 的空态分支）。
  __setBucketForTesting(WORKDIR, {
    hydrated: true,
    tabs: [{ id: 't1', createdAt: 0, state: null }],
    activeTabId: 't1',
  });
  pendingRafCallbacks = [];
  vi.stubGlobal('requestAnimationFrame', (cb: (time: number) => void) => {
    pendingRafCallbacks.push(cb);
    return pendingRafCallbacks.length;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    pendingRafCallbacks = pendingRafCallbacks.filter((_, index) => index + 1 !== id);
  });
});

afterEach(() => {
  cleanup();
  __resetTerminalDockForTesting();
  vi.unstubAllGlobals();
});

describe('TerminalDockHost 拖高 · 单 rAF 节流（E11c）', () => {
  it('同帧 100 条 pointermove 只提交一次布局更新，且提交的是最新位置', () => {
    showTerminal();
    const { view, commitsSince } = renderWithCommitCounter();
    const grab = getSeparator(view.container);
    pointerDown(grab, 400);

    const before = commitsSince();
    // 100 条 move 全部落在同一帧内（真实批量派发同款：move 之间不翻帧）。
    for (let i = 1; i <= 100; i += 1) {
      firePointer('pointermove', 400 - i);
    }
    // 旧实现：100 条 move 各 setHeight 一次 → 100 次重渲染。新实现：move 只记账，
    // 批量期间零渲染 —— 这正是节流点本身。
    expect(commitsSince() - before).toBe(0);
    // rAF 只排了一次，不被后续 move 叠加。
    expect(pendingRafCallbacks).toHaveLength(1);

    flushRafFrames(1); // 帧来了：一帧恰好一次提交
    expect(commitsSince() - before).toBe(1);
    // 提交的是 latest pointer（最后一条 move），不是第一条：280 + (400 − 300)。
    expect(getDockHeight(view.container)).toBe(`${DOCK.initial + 100}px`);
  });

  it('跨帧拖拽每帧最多一次更新：第二帧 100 条 move 仍只提交一次', () => {
    showTerminal();
    const { view, commitsSince } = renderWithCommitCounter();
    const grab = getSeparator(view.container);
    pointerDown(grab, 400);
    for (let i = 1; i <= 100; i += 1) firePointer('pointermove', 400 - i);
    flushRafFrames(1);
    const before = commitsSince();

    for (let i = 1; i <= 100; i += 1) firePointer('pointermove', 300 - i);
    flushRafFrames(1);

    // 高度从拖拽起点绝对计算：280 + (400 − 200) = 480（两帧 latest 的连续位移）。
    expect(getDockHeight(view.container)).toBe(`${DOCK.initial + 200}px`);
    // 第二帧同样只提交一次（旧实现这里会是 100）。
    expect(commitsSince() - before).toBe(1);
  });

  it('pointerup 同步提交最终高度（不等 rAF 尾巴，防丢最后位置）', () => {
    showTerminal();
    const { view } = renderWithCommitCounter();
    const grab = getSeparator(view.container);
    pointerDown(grab, 400);
    firePointer('pointermove', 370); // 拖高 30px，rAF 挂着
    expect(pendingRafCallbacks).toHaveLength(1);

    firePointer('pointerup', 350); // 松手位置比最后一条 move 又高了 20px
    // 松手立刻生效：用的是 pointerup 事件里的最后位置，不等下一帧。
    expect(getDockHeight(view.container)).toBe(`${DOCK.initial + 50}px`);
    // rAF 尾巴被取消：松手后翻帧不再改高度、不重复提交。
    flushRafFrames(3);
    expect(getDockHeight(view.container)).toBe(`${DOCK.initial + 50}px`);
  });

  it('pointerup 后监听器移除：后续 pointermove 不再改高度、不再排 rAF', () => {
    showTerminal();
    const { view } = renderWithCommitCounter();
    const grab = getSeparator(view.container);
    pointerDown(grab, 400);
    firePointer('pointermove', 370);
    firePointer('pointerup', 370);

    for (let i = 1; i <= 100; i += 1) firePointer('pointermove', 370 - i);
    expect(pendingRafCallbacks).toHaveLength(0); // 没有新 rAF
    expect(getDockHeight(view.container)).toBe(`${DOCK.initial + 30}px`);
  });

  it('拖拽中断（组件卸载）时 rAF 取消、监听器移除，卸载后翻帧不 setState', () => {
    showTerminal();
    const { view } = renderWithCommitCounter();
    const grab = getSeparator(view.container);
    pointerDown(grab, 400);
    firePointer('pointermove', 370);
    expect(pendingRafCallbacks).toHaveLength(1);

    view.unmount();
    expect(pendingRafCallbacks).toHaveLength(0); // 卸载即取消 rAF
    // 卸载后翻帧：没有挂着的 rAF，没有 setState 崩溃或隐藏更新。
    expect(() => flushRafFrames(2)).not.toThrow();
    // 拖拽监听器也随卸载移除：后续 move/up 不再触发任何事。
    expect(() => {
      firePointer('pointermove', 340);
      firePointer('pointerup', 340);
    }).not.toThrow();
  });

  it('拖到最小高度以下仍被夹在 120px（最小高度行为不变）', () => {
    showTerminal();
    const { view } = renderWithCommitCounter();
    const grab = getSeparator(view.container);
    pointerDown(grab, 400);
    for (let i = 1; i <= 500; i += 1) firePointer('pointermove', 400 + i);
    flushRafFrames(1);
    expect(getDockHeight(view.container)).toBe(`${DOCK.min}px`);
  });
});
