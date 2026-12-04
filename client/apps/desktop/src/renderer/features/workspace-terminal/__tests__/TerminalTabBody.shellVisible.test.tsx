// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TerminalTabBody } from '../TerminalTabBody';
import type { TabKindHostContext } from '../../right-sidebar/types';

// jsdom 没有布局：给终端槽位一个可测量的尺寸，fit 才会照常执行。
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 800 });
Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 480 });


/**
 * 右栏折叠时创建的终端，展开后必须重新 fit + 把新列数推给 pty。
 *
 * 折叠期间容器宽度是 0，xterm 按 0 宽 fit 出的 cols/rows 不能信；展开只改
 * `shellVisible`（不改 `active` —— 终端创建时就已经是本工作区的 active 终端，只是
 * 宿主整体不可见），修复前没有任何时机会在这一跳补 fit，只能等用户手动拖一下面板
 * （ResizeObserver 那次才踩中）才恢复。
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

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;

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

/** 折叠期间按 0 宽 fit 出的 floor 值（FitAddon 实际实现里 cols 的下限是 2）。 */
const COLLAPSED_SIZE = { cols: 2, rows: 24 };
/** 展开后容器真实尺寸对应的 fit 结果。 */
const EXPANDED_SIZE = { cols: 120, rows: 40 };

function fakeEntry() {
  const terminal = {
    element: document.createElement('div'),
    options: { fontFamily: '"SF Mono", Menlo, Monaco, "Cascadia Code", "Courier New", monospace', fontSize: 13 },
    open: vi.fn(),
    write: vi.fn(),
    focus: vi.fn(),
    cols: COLLAPSED_SIZE.cols,
    rows: COLLAPSED_SIZE.rows,
    onData: () => ({ dispose: vi.fn() }),
  };
  return {
    terminal,
    // fit() 模拟真实 FitAddon：折叠(容器 0 宽)时算出 floor 值，展开后算出真实值。
    // 用一个可变标记区分两种状态,而不是 hard-code "第几次调用"——更贴近真实行为
    // (fit 的结果取决于当下容器尺寸,不是调用次数)。
    fitAddon: {
      fit: vi.fn(() => {
        const size = fakeEntry_expanded ? EXPANDED_SIZE : COLLAPSED_SIZE;
        terminal.cols = size.cols;
        terminal.rows = size.rows;
      }),
    },
    lastSize: { ...COLLAPSED_SIZE },
    ptyAttached: false,
  };
}

// 模块级开关：mount 时（shellVisible=false）容器是 0 宽，测试中途翻到 true 模拟
// 展开动作让 fit() 算出真实尺寸。
let fakeEntry_expanded = false;

function installTerminalApi() {
  (globalThis as unknown as { window: { electronAPI: unknown } }).window.electronAPI = {
    terminal: {
      create: vi.fn().mockResolvedValue({ shellId: 'bash', shellDisplayName: 'AWB', pid: 1 }),
      restart: vi.fn().mockResolvedValue({ shellId: 'bash', shellDisplayName: 'AWB', pid: 2 }),
      write: vi.fn().mockResolvedValue(undefined),
      resize: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn().mockResolvedValue(undefined),
      onData: () => () => {},
      onExit: () => () => {},
    },
  };
}

const LIVE_STATE = {
  created: true,
  exited: null,
  title: '',
  shellId: 'bash',
  shellDisplayName: 'AWB',
};

beforeEach(() => {
  fakeEntry_expanded = false;
  installTerminalApi();
  // 让 requestAnimationFrame 同步执行,不用在每个测试里手动 flush 一帧。
  vi.stubGlobal('requestAnimationFrame', (cb: (time: number) => void) => {
    cb(0);
    return 0;
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('TerminalTabBody shellVisible → fit', () => {
  it('re-fits and pushes the new size once the collapsed sidebar becomes visible', async () => {
    const entry = fakeEntry();
    getOrCreateXterm.mockImplementation(() => entry);
    const resizeSpy = window.electronAPI.terminal.resize as ReturnType<typeof vi.fn>;

    // 创建于折叠状态：active 已经是 true（本工作区唯一/当前终端），shellVisible
    // 是 false（右栏整体收起，宽度 0）。
    // ctx 用同一个引用横跨两次渲染——真实宿主(WorkspaceTerminalBody/PluginBodyHost)
    // 都用 useMemo 稳住 ctx identity,这里如果每次渲染都 new 一个 ctx,会让 effect #1
    // 的 [tabId, patchState] 依赖误判成"变了"而重新 mount,污染本测试要观察的效果。
    const ctx = makeCtx('wst_1');
    const { rerender } = render(
      <TerminalTabBody state={LIVE_STATE} ctx={ctx} active shellVisible={false} />,
    );

    // mount 时的 fit（effect #1 + ResizeObserver 初始 fit）按 0 宽算出 floor 值，
    // 与 lastSize 相同,不会推 resize。
    expect(entry.terminal.cols).toBe(COLLAPSED_SIZE.cols);
    resizeSpy.mockClear();

    // 用户展开右栏：容器真实尺寸出现了,只是 shellVisible 翻真，active 不变。
    fakeEntry_expanded = true;
    act(() => {
      rerender(<TerminalTabBody state={LIVE_STATE} ctx={ctx} active shellVisible />);
    });

    // 修复前：没有任何 effect 依赖 shellVisible，这里 fit 不会被再次调用，
    // cols/rows 停在折叠时的 floor 值，也不会有新的 resize IPC。
    expect(entry.terminal.cols).toBe(EXPANDED_SIZE.cols);
    expect(entry.terminal.rows).toBe(EXPANDED_SIZE.rows);
    // PTY 仍在 re-attach 时，新尺寸由 create 回执后补推（不在无 owner 时推 resize）。
    await waitFor(() =>
      expect(resizeSpy).toHaveBeenCalledWith('wst_1', EXPANDED_SIZE.cols, EXPANDED_SIZE.rows),
    );
  });

  it('does not steal focus merely because the sidebar expanded (only an active-tab switch should)', () => {
    const entry = fakeEntry();
    getOrCreateXterm.mockImplementation(() => entry);
    const focusSpy = entry.terminal.focus as ReturnType<typeof vi.fn>;

    const ctx = makeCtx('wst_1');
    const { rerender } = render(
      <TerminalTabBody state={LIVE_STATE} ctx={ctx} active shellVisible={false} />,
    );
    focusSpy.mockClear();

    fakeEntry_expanded = true;
    act(() => {
      rerender(<TerminalTabBody state={LIVE_STATE} ctx={ctx} active shellVisible />);
    });

    expect(focusSpy).not.toHaveBeenCalled();
  });
});
