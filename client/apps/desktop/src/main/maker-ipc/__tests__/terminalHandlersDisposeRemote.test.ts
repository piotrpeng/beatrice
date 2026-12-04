/**
 * `disposeRemoteTerminalSessions` —— main/awb/ipc.ts 换号清场用的收口导出。真正的 dispose 逻辑在 PtyManager 自己的单测里
 * (ptyManager.test.ts),这里只钉两件事:
 *   - registerTerminalHandlers 建的 manager 会被记下来,后续调用真的转发过去;
 *   - 还没 register 过时是 no-op,不抛错。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
}));

const disposeRemoteSessions = vi.fn();
vi.mock('../../terminal/ptyManager.js', () => ({
  PtyManager: vi.fn().mockImplementation(() => ({
    disposeRemoteSessions,
  })),
}));

vi.mock('../../terminal/shellResolver.js', () => ({
  probeAvailableShells: vi.fn(() => []),
}));

vi.mock('../../terminal/terminalPrefsStore.js', () => ({
  getDefaultShellPref: vi.fn(() => 'auto'),
  getTerminalDock: vi.fn(() => 'sidebar'),
  setDefaultShellPref: vi.fn(),
  setTerminalDock: vi.fn(),
}));

describe('disposeRemoteTerminalSessions', () => {
  afterEach(() => {
    vi.resetModules();
    disposeRemoteSessions.mockClear();
  });

  it('register 之前调用是 no-op,不抛错', async () => {
    const { disposeRemoteTerminalSessions } = await import('../terminal-handlers.js');
    expect(() => disposeRemoteTerminalSessions()).not.toThrow();
    expect(disposeRemoteSessions).not.toHaveBeenCalled();
  });

  it('register 之后调用转发到那个 PtyManager 实例', async () => {
    const { registerTerminalHandlers, disposeRemoteTerminalSessions } = await import(
      '../terminal-handlers.js'
    );
    registerTerminalHandlers();
    disposeRemoteTerminalSessions();
    expect(disposeRemoteSessions).toHaveBeenCalledTimes(1);
  });
});
