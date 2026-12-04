/**
 * closeTerminalAndDispose 的收尾动作：关掉工作区里**最后一条**终端时，还开着的
 * 底部横条要一并收起 —— 页签行整段消失后，面板体留在原处就是一块纯空白的半屏
 * （用户实测）。还剩别的终端时不收。
 *
 * store / disposeTerminal / dock state 都是模块级单例：store 用假实现替换
 * （真 store 走 IPC），dock state 用真模块（showTerminal 铺开、断言后复位）。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

const closeState = vi.hoisted(() => ({ removedTabId: '' as string | '' }));
const { disposeTerminalResources } = vi.hoisted(() => ({ disposeTerminalResources: vi.fn() }));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));

vi.mock('../store', () => ({
  // 假 bucket：closeTerminal 抽走 removedTabId 那一行，其余读写都在这份上。
  getBucket: () => ({
    hydrated: true,
    tabs: closeState.removedTabId
      ? [{ id: 't1', createdAt: 0, state: null }].filter((t) => t.id !== closeState.removedTabId)
      : [
          { id: 't1', createdAt: 0, state: null },
          { id: 't2', createdAt: 0, state: null },
        ],
    activeTabId: 't1',
  }),
  closeTerminal: vi.fn(async (_key: string, tabId: string) => {
    closeState.removedTabId = tabId;
  }),
  ensureHydrated: vi.fn(async () => {}),
  addTerminal: vi.fn(),
  setActiveTerminal: vi.fn(),
  subscribe: vi.fn(() => () => {}),
}));

vi.mock('../disposeTerminal', () => ({ disposeTerminalResources }));

import { closeTerminalAndDispose } from '../actions';
import { __resetTerminalDockForTesting, isTerminalDockBottomOpen, showTerminal } from '../useTerminalDock';

afterEach(() => {
  closeState.removedTabId = '';
  vi.clearAllMocks();
  __resetTerminalDockForTesting();
});

describe('closeTerminalAndDispose 的底部横条收尾', () => {
  it('关掉最后一条时收起还开着的底部横条', async () => {
    showTerminal();
    expect(isTerminalDockBottomOpen()).toBe(true);

    await closeTerminalAndDispose('ws1', 't1');
    await closeTerminalAndDispose('ws1', 't2');

    // 两条都关完后 bucket 为空，底部横条自动收起 —— 不留空面板。
    expect(disposeTerminalResources).toHaveBeenCalledTimes(2);
    expect(isTerminalDockBottomOpen()).toBe(false);
  });

  it('还剩别的终端时不收', async () => {
    showTerminal();
    await closeTerminalAndDispose('ws1', 't2');

    // 只关了一条，bucket 里还有 t1，横条照旧开着。
    expect(isTerminalDockBottomOpen()).toBe(true);
  });

  it('横条本来就没开时不动作', async () => {
    await closeTerminalAndDispose('ws1', 't1');
    await closeTerminalAndDispose('ws1', 't2');

    // 没开就谈不上收：状态保持收起，不报错即可。
    expect(isTerminalDockBottomOpen()).toBe(false);
  });
});
