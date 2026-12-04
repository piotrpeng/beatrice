// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TabKindHostContext } from '../../right-sidebar/types';

/**
 * 右栏收起到 0 宽时，ResizeObserver 和已排队的 fit 都不能把极窄的 cols 推给 PTY
 * （否则 Server 上的 shell 输出会按两三列回绕），展开后再按真实尺寸同步。
 */

const fit = vi.fn();
const resize = vi.fn(async () => undefined);
const entry = {
  terminal: {
    options: { fontFamily: '"SF Mono", Menlo, Monaco, "Cascadia Code", "Courier New", monospace', fontSize: 13 },
    cols: 80,
    rows: 24,
    element: undefined,
    open: vi.fn(),
    onData: vi.fn(() => ({ dispose: vi.fn() })),
    write: vi.fn(),
    focus: vi.fn(),
  },
  fitAddon: { fit },
  lastSize: { cols: 80, rows: 24 },
  ptyAttached: true,
};

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/ui/spinner', () => ({ Spinner: () => null }));
vi.mock('../lib/xtermPool', () => ({
  getOrCreateXterm: () => entry,
}));

import { TerminalTabBody } from '../TerminalTabBody';

// jsdom 没有布局：给终端槽位一个可测量的尺寸，fit 才会照常执行。
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 800 });
Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 480 });


class TestResizeObserver {
  static callback: ResizeObserverCallback | null = null;
  constructor(callback: ResizeObserverCallback) {
    TestResizeObserver.callback = callback;
  }
  observe() {}
  disconnect() {}
  unobserve() {}
}

function makeContext(): TabKindHostContext {
  return {
    tabId: 'terminal-1',
    sessionId: 'session-1',
    workdir: 'awb://default',
    remoteHostId: 'awb',
    patchState: vi.fn(),
    onVisibilityChange: vi.fn(),
    setCloseInterceptor: vi.fn(() => vi.fn()),
  };
}

const STATE = { created: true, exited: null, title: '', shellId: '', shellDisplayName: '' };

beforeEach(() => {
  fit.mockClear();
  resize.mockClear();
  entry.terminal.open.mockClear();
  entry.terminal.onData.mockClear();
  entry.terminal.cols = 80;
  entry.terminal.rows = 24;
  entry.lastSize = { cols: 80, rows: 24 };
  TestResizeObserver.callback = null;
  vi.stubGlobal('ResizeObserver', TestResizeObserver);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      terminal: {
        create: vi.fn(async () => ({ shellId: 'bash', shellDisplayName: 'AWB' })),
        resize,
        restart: vi.fn(),
        write: vi.fn(),
        onData: vi.fn(() => vi.fn()),
        onExit: vi.fn(() => vi.fn()),
      },
    },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('TerminalTabBody collapsed sidebar', () => {
  it('does not fit or resize the PTY while the sidebar is collapsed, then refits when visible', () => {
    const ctx = makeContext();
    const view = render(
      <TerminalTabBody state={STATE} ctx={ctx} active shellVisible={false} />,
    );

    TestResizeObserver.callback?.([], {} as ResizeObserver);
    expect(fit).not.toHaveBeenCalled();
    expect(resize).not.toHaveBeenCalled();

    entry.terminal.cols = 100;
    view.rerender(<TerminalTabBody state={STATE} ctx={ctx} active shellVisible />);

    expect(fit).toHaveBeenCalled();
    expect(resize).toHaveBeenCalledWith('terminal-1', 100, 24);
  });

  it('drops already queued fits when the sidebar collapses before their animation frame', () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    const ctx = makeContext();
    const view = render(<TerminalTabBody state={STATE} ctx={ctx} active shellVisible />);
    expect(frames.length).toBeGreaterThan(0);

    entry.terminal.cols = 2;
    view.rerender(<TerminalTabBody state={STATE} ctx={ctx} active shellVisible={false} />);
    for (const frame of frames) frame(0);

    expect(resize).not.toHaveBeenCalled();
  });
});
