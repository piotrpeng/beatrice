// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TerminalTabBody } from '../TerminalTabBody';
import type { TabKindHostContext } from '../../right-sidebar/types';
import type { TerminalExitInfo } from '../../../../shared/terminal-bridge';

// jsdom 没有布局：给终端槽位一个可测量的尺寸，fit 才会照常执行。
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 800 });
Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 480 });


/**
 * 终端退出后的页签处置：**失败才留**（用户口径）。
 *
 * 跑完的（码 0）自动关页签，别让用户手动收拾一堆已经没用的终端；非 0 / 被信号杀 /
 * 被平台按上限回收的留着 —— 那几种情况用户需要看到发生了什么，页签上带退出码。
 */

const { getOrCreateXterm } = vi.hoisted(() => ({ getOrCreateXterm: vi.fn() }));

vi.mock('../lib/xtermPool', () => ({
  getOrCreateXterm,
  disposeXterm: vi.fn(),
  openTerminalExternalLink: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

/** 抓住 onExit 的订阅回调，测试里手动触发退出事件。 */
let fireExit: ((evt: { id: string; exit: TerminalExitInfo }) => void) | null = null;
/** E7 keyed 订阅的 mock 按 id 收口:注册 id 之外的帧不派发(过滤在 preload)。 */
let exitSubscriptions: Map<string, (evt: { id: string; exit: TerminalExitInfo }) => void> | null =
  null;

function installTerminalApi() {
  exitSubscriptions = new Map();
  fireExit = null;
  (globalThis as unknown as { window: { electronAPI: unknown } }).window.electronAPI = {
    terminal: {
      create: vi.fn().mockResolvedValue({ shellId: 'bash', shellDisplayName: 'AWB', pid: 1 }),
      restart: vi.fn().mockResolvedValue({ shellId: 'bash', shellDisplayName: 'AWB', pid: 2 }),
      write: vi.fn().mockResolvedValue(undefined),
      resize: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn().mockResolvedValue(undefined),
      onData: () => () => {},
      onExit: (id: string, cb: (evt: { id: string; exit: TerminalExitInfo }) => void) => {
        exitSubscriptions?.set(id, cb);
        fireExit = cb;
        return () => {
          exitSubscriptions?.delete(id);
        };
      },
    },
  };
}

/** 模拟 preload keyed 路由:只把命中注册 id 的事件派发给那个回调。 */
function fireExitFor(id: string, exit: TerminalExitInfo): void {
  const cb = exitSubscriptions?.get(id);
  if (cb) cb({ id, exit });
}

function fakeEntry() {
  return {
    terminal: {
      options: { fontFamily: '"SF Mono", Menlo, Monaco, "Cascadia Code", "Courier New", monospace', fontSize: 13 },
      element: document.createElement('div'),
      open: vi.fn(),
      write: vi.fn(),
      focus: vi.fn(),
      cols: 80,
      rows: 24,
      onData: () => ({ dispose: vi.fn() }),
    },
    fitAddon: { fit: vi.fn() },
    lastSize: { cols: 80, rows: 24 },
    ptyAttached: false,
  };
}

function makeCtx(patchState: (p: unknown) => void): TabKindHostContext {
  return {
    tabId: 'wst_1',
    sessionId: '',
    workdir: 'awb://default',
    remoteHostId: 'awb',
    patchState,
    onVisibilityChange: () => {},
    setCloseInterceptor: () => () => {},
  };
}

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;

afterEach(() => {
  cleanup();
  fireExit = null;
  exitSubscriptions = null;
  vi.clearAllMocks();
});

const LIVE_STATE = {
  created: true,
  exited: null,
  title: '',
  shellId: 'bash',
  shellDisplayName: 'AWB',
};

function renderBody(onExitedSuccessfully?: () => void) {
  getOrCreateXterm.mockReturnValue(fakeEntry());
  render(
    <TerminalTabBody
      state={LIVE_STATE}
      ctx={makeCtx(vi.fn())}
      active
      onExitedSuccessfully={onExitedSuccessfully}
    />,
  );
}

describe('TerminalTabBody exit handling', () => {
  it('reports a clean exit so the host can close the tab', async () => {
    installTerminalApi();
    const onExitedSuccessfully = vi.fn();
    renderBody(onExitedSuccessfully);

    await act(async () => {
      fireExitFor('wst_1', { code: 0, signal: null });
    });

    expect(onExitedSuccessfully).toHaveBeenCalledTimes(1);
  });

  it('keeps the tab when the command failed', async () => {
    installTerminalApi();
    const onExitedSuccessfully = vi.fn();
    renderBody(onExitedSuccessfully);

    await act(async () => {
      fireExitFor('wst_1', { code: 3, signal: null });
    });

    // 非 0 退出要留着 —— 用户得看见刚才那条命令是怎么挂的。
    expect(onExitedSuccessfully).not.toHaveBeenCalled();
  });

  it('keeps the tab when the process was killed by a signal', async () => {
    installTerminalApi();
    const onExitedSuccessfully = vi.fn();
    renderBody(onExitedSuccessfully);

    await act(async () => {
      // 退出码可能是 0（shell 报"正常结束"），但被 SIGTERM 杀掉不是用户跑完了。
      fireExitFor('wst_1', { code: 0, signal: 'SIGTERM' });
    });

    expect(onExitedSuccessfully).not.toHaveBeenCalled();
  });

  it('keeps the tab when the platform reclaimed it', async () => {
    installTerminalApi();
    const onExitedSuccessfully = vi.fn();
    renderBody(onExitedSuccessfully);

    await act(async () => {
      // 平台按上限回收的终端必须留着并显示"已回收"——否则用户会以为是自己敲了
      // exit，而其实是平台把它拿走了。
      fireExitFor('wst_1', { code: 0, signal: null, reason: 'capacity' });
    });

    expect(onExitedSuccessfully).not.toHaveBeenCalled();
  });

  it('ignores exit events belonging to another terminal', async () => {
    installTerminalApi();
    const onExitedSuccessfully = vi.fn();
    renderBody(onExitedSuccessfully);

    await act(async () => {
      fireExitFor('some-other-tab', { code: 0, signal: null });
    });

    // 面板里所有终端都订阅同一个事件流、按 id 过滤；漏掉过滤会让关掉任意一条
    // 终端时把别的页签也一起关了。
    expect(onExitedSuccessfully).not.toHaveBeenCalled();
  });

  it('does not close the tab when the host did not ask for auto-close', async () => {
    installTerminalApi();
    // 独立子窗口等没有"关掉这一条"语义的宿主不传回调，行为应与改造前一致。
    renderBody(undefined);

    await act(async () => {
      fireExitFor('wst_1', { code: 0, signal: null });
    });

    // 没有回调可调 —— 这里断言的是"不炸"，页签照旧留着。
    expect(fireExit).not.toBeNull();
  });
});
