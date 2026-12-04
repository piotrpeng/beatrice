// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TerminalTabBody } from '../TerminalTabBody';
import type { TabKindHostContext } from '../../right-sidebar/types';
import type { TerminalDataEvent } from '../../../../shared/terminal-bridge';

// jsdom 没有布局：给终端槽位一个可测量的尺寸，fit 才会照常执行。
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 800 });
Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 480 });


/**
 * E7 —— PTY 帧按 terminal id 唯一路由（preload keyed router 的 renderer 半边）。
 *
 * 判据（执行计划「性能结构判据」）：N 个终端、单 id 100 帧 → 只有目标 id 的
 * callback 被调用 100 次，其余为 0。落在 renderer 侧就是：TerminalTabBody 按
 * 自己的 tabId 订阅（`onData(id, cb)`），不再收全量帧后自行过滤。
 *
 * 对旧实现（广播 + 组件内 `data.id !== tabId` 过滤）跑红：旧组件调用
 * `onData(callback)`（第一个参数是函数而不是 id），本文件的订阅形状断言与
 * 「未命中 tab 的 write 次数为 0」都不成立。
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

/** 按 id 记录订阅的假 bridge —— 新契约是 onData(id, cb)。 */
function installKeyedTerminalApi() {
  const dataHandlers = new Map<string, Set<(evt: TerminalDataEvent) => void>>();
  const exitHandlers = new Map<string, Set<(evt: unknown) => void>>();
  const onDataSpy = vi.fn((id: string, _cb: unknown) => {
    const set = dataHandlers.get(id) ?? new Set();
    set.add(_cb as (evt: TerminalDataEvent) => void);
    dataHandlers.set(id, set);
    return () => {
      set.delete(_cb as (evt: TerminalDataEvent) => void);
    };
  });
  const onExitSpy = vi.fn((id: string, cb: unknown) => {
    const set = exitHandlers.get(id) ?? new Set();
    set.add(cb as (evt: unknown) => void);
    exitHandlers.set(id, set);
    return () => {
      set.delete(cb as (evt: unknown) => void);
    };
  });
  (globalThis as unknown as { window: { electronAPI: unknown } }).window.electronAPI = {
    terminal: {
      create: vi.fn().mockResolvedValue({ shellId: 'bash', shellDisplayName: 'AWB', pid: 1 }),
      restart: vi.fn().mockResolvedValue({ shellId: 'bash', shellDisplayName: 'AWB', pid: 2 }),
      write: vi.fn().mockResolvedValue(undefined),
      resize: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn().mockResolvedValue(undefined),
      onData: onDataSpy,
      onExit: onExitSpy,
    },
  };
  return {
    onDataSpy,
    fireData(id: string, chunk: string): void {
      for (const cb of dataHandlers.get(id) ?? []) cb({ id, chunk });
    },
  };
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

function makeCtx(tabId: string): TabKindHostContext {
  return {
    tabId,
    sessionId: '',
    workdir: 'awb://default',
    remoteHostId: 'awb',
    patchState: vi.fn(),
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

const LIVE_STATE = {
  created: true,
  exited: null,
  title: '',
  shellId: 'bash',
  shellDisplayName: 'AWB',
};

function renderBody(tabId: string) {
  getOrCreateXterm.mockImplementation(() => fakeEntry());
  render(<TerminalTabBody state={LIVE_STATE} ctx={makeCtx(tabId)} active />);
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('TerminalTabBody PTY frame routing', () => {
  it('subscribes with its own tab id, not a broadcast callback', () => {
    const { onDataSpy } = installKeyedTerminalApi();
    renderBody('wst_1');
    expect(onDataSpy).toHaveBeenCalledWith('wst_1', expect.any(Function));
    cleanup();
    renderBody('wst_2');
    expect(onDataSpy).toHaveBeenCalledWith('wst_2', expect.any(Function));
  });

  it('writes frames of its own id and never receives frames of other ids', async () => {
    const api = installKeyedTerminalApi();
    // 两条 tab 同时挂载(隐藏 tab 常驻正是 E7 的成本现场)。
    renderBody('wst_1');
    renderBody('wst_2');

    await act(async () => {
      for (let n = 0; n < 100; n += 1) api.fireData('wst_1', `chunk-${n}`);
    });

    // 两条 tab 的 entry 是各自 fake;只有 wst_1 的 xterm.write 被触发 100 次,
    // wst_2 一个帧都不该收到(旧广播形态下它会收到 100 次)。
    const entries = getOrCreateXterm.mock.results.map((r) => r.value);
    const writes = entries.map((e) => e.terminal.write as ReturnType<typeof vi.fn>);
    expect(writes[0]).toHaveBeenCalledTimes(100);
    expect(writes[1]).not.toHaveBeenCalled();
  });

  it('delivers a frame for an unknown id to nobody', () => {
    const api = installKeyedTerminalApi();
    renderBody('wst_1');

    expect(() => api.fireData('ghost-tab', 'x')).not.toThrow();
    const entry = getOrCreateXterm.mock.results[0]?.value;
    expect((entry.terminal.write as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });
});
