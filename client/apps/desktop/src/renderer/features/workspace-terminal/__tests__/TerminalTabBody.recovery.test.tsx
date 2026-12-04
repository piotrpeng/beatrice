// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TerminalTabBody } from '../TerminalTabBody';
import type { TabKindHostContext } from '../../right-sidebar/types';

// jsdom 没有布局：给终端槽位一个可测量的尺寸，fit 才会照常执行。
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 800 });
Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 480 });


/**
 * 一条终端在「main 里还留着已退出的同 id 会话」时该怎么自愈。
 *
 * 现场（L4 走查抓到）：app 里的 PTY 活得比 renderer 长 —— HMR / 窗口重载 / 渲染进程
 * 崩溃恢复之后，本窗口的 ptyAttached 与持久化的 created 都对不上真实状态，于是
 * `terminal.create` 撞上 `already exists (exited)` 被拒，界面弹「无法启动终端」。
 * 用户诉求只是「给我一个能用的终端」，所以这里要原地换一条新 PTY（restart），
 * 而不是把 main 的内部状态泄漏成一条启动失败。
 */

const { getOrCreateXterm, disposeXterm } = vi.hoisted(() => ({
  getOrCreateXterm: vi.fn(),
  disposeXterm: vi.fn(),
}));

vi.mock('../lib/xtermPool', () => ({
  getOrCreateXterm,
  disposeXterm,
  openTerminalExternalLink: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

function fakeEntry() {
  const root = document.createElement('div');
  return {
    terminal: {
      options: { fontFamily: '"SF Mono", Menlo, Monaco, "Cascadia Code", "Courier New", monospace', fontSize: 13 },
      element: root,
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

function installTerminalApi(overrides: Record<string, unknown> = {}) {
  const api = {
    create: vi.fn().mockResolvedValue({ shellId: 'bash', shellDisplayName: 'AWB', pid: 1 }),
    restart: vi.fn().mockResolvedValue({ shellId: 'bash', shellDisplayName: 'AWB', pid: 2 }),
    write: vi.fn().mockResolvedValue(undefined),
    resize: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn().mockResolvedValue(undefined),
    onData: () => () => {},
    onExit: () => () => {},
    ...overrides,
  };
  (globalThis as unknown as { window: { electronAPI: unknown } }).window.electronAPI = {
    terminal: api,
  };
  return api;
}

// jsdom 不带 ResizeObserver，而 TerminalTabBody 的 resize 通路要它。
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('TerminalTabBody exited-session recovery', () => {
  it('restarts in place when create hits an exited session of the same id', async () => {
    getOrCreateXterm.mockReturnValue(fakeEntry());
    const api = installTerminalApi({
      create: vi.fn().mockRejectedValue(
        new Error(
          "Error invoking remote method 'terminal:create': Error: [TERMINAL_SPAWN_FAILED] " +
            'failed to spawn pty: terminal session already exists (exited): wst_1',
        ),
      ),
    });
    const patchState = vi.fn();

    render(
      <TerminalTabBody
        state={{ created: false, exited: null, title: '', shellId: '', shellDisplayName: '' }}
        ctx={makeCtx(patchState)}
        active
      />,
    );

    await waitFor(() => expect(api.restart).toHaveBeenCalledWith('wst_1'));
    // 自愈后要把状态补成「活着」，否则 overlay 仍显示旧退出。
    await waitFor(() =>
      expect(patchState).toHaveBeenCalledWith(
        expect.objectContaining({ created: true, exited: null }),
      ),
    );
  });

  it('does not restart on an unrelated spawn failure', async () => {
    getOrCreateXterm.mockReturnValue(fakeEntry());
    const api = installTerminalApi({
      create: vi.fn().mockRejectedValue(
        new Error("[TERMINAL_SPAWN_FAILED] failed to spawn pty: ENOENT /bin/nope"),
      ),
    });

    render(
      <TerminalTabBody
        state={{ created: false, exited: null, title: '', shellId: '', shellDisplayName: '' }}
        ctx={makeCtx(vi.fn())}
        active
      />,
    );

    // 真正的启动失败不能靠 restart 掩盖（那会把错误信息吃掉、重试同一件做不到的事）。
    await waitFor(() => expect(api.create).toHaveBeenCalled());
    expect(api.restart).not.toHaveBeenCalled();
  });
});
