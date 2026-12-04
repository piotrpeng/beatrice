// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceTerminalPanel } from '../WorkspaceTerminalPanel';
import { _resetStore, __setBucketForTesting } from '../store';

// 终端渲染体（xterm + PTY 桥）与本用例无关，替换成可断言的标记元素 —— 这样测的是
// **面板的分组/可见性逻辑**，不是 xterm 本身。
const disposeXterm = vi.fn();
vi.mock('../lib/xtermPool', async () => {
  const actual = await vi.importActual<typeof import('../lib/xtermPool')>('../lib/xtermPool');
  return { ...actual, disposeXterm: (id: string) => disposeXterm(id) };
});

vi.mock('../TerminalTabBody', () => ({
  TerminalTabBody: ({ ctx }: { ctx: { tabId: string; workdir: string } }) => (
    <div data-testid="terminal-body" data-tab={ctx.tabId} data-workdir={ctx.workdir} />
  ),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    // 直接回显 key，断言时可以点名界面上出现的是哪条文案。
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}));

function installIpc(list: unknown = { tabs: [], activeTabId: null }) {
  const ipc = {
    list: vi.fn().mockResolvedValue(list),
    upsert: vi.fn().mockResolvedValue({ ok: true }),
    close: vi.fn().mockResolvedValue({ ok: true }),
    setActive: vi.fn().mockResolvedValue({ ok: true }),
    reorder: vi.fn().mockResolvedValue({ ok: true }),
  };
  (globalThis as unknown as { window: { electronAPI: unknown } }).window.electronAPI = {
    localDb: { workspaceTerminalTabs: ipc },
    terminal: {
      getDock: vi.fn().mockResolvedValue('sidebar'),
      setDock: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn().mockResolvedValue(undefined),
    },
  };
  return ipc;
}

beforeEach(() => {
  _resetStore();
  disposeXterm.mockClear();
});

afterEach(() => {
  cleanup();
});

describe('WorkspaceTerminalPanel', () => {
  it('renders the terminals of its own workspace only', async () => {
    installIpc();
    __setBucketForTesting('awb://alpha', {
      hydrated: true,
      tabs: [
        { id: 'a1', state: null, createdAt: 1 },
        { id: 'a2', state: null, createdAt: 2 },
      ],
      activeTabId: 'a1',
    });
    __setBucketForTesting('awb://beta', {
      hydrated: true,
      tabs: [{ id: 'b1', state: null, createdAt: 1 }],
      activeTabId: 'b1',
    });

    // 两个工作区各渲染一次，**各自**只看到自己那组。只测一个方向的话，
    // 「面板永远读同一个桶」这种坏法会漏过去。
    const { unmount } = render(
      <WorkspaceTerminalPanel workdir="awb://alpha" remoteHostId="awb" active />,
    );
    const alphaBodies = await screen.findAllByTestId('terminal-body');
    expect(alphaBodies.map((el) => el.getAttribute('data-tab'))).toEqual(['a1', 'a2']);
    unmount();

    render(<WorkspaceTerminalPanel workdir="awb://beta" remoteHostId="awb" active />);
    const betaBodies = await screen.findAllByTestId('terminal-body');
    expect(betaBodies.map((el) => el.getAttribute('data-tab'))).toEqual(['b1']);
  });

  it('shows the same terminals for another chat on the same workspace', async () => {
    installIpc();
    // 同一工作区、另一棵 worktree 子树（另一个对话）—— 面板必须看到同一组。
    __setBucketForTesting('awb://alpha', {
      hydrated: true,
      tabs: [{ id: 'a1', state: null, createdAt: 1 }],
      activeTabId: 'a1',
    });

    render(
      <WorkspaceTerminalPanel
        workdir="awb://alpha/.cindy-worktrees/fix-login"
        remoteHostId="awb"
        active
      />,
    );

    const bodies = await screen.findAllByTestId('terminal-body');
    expect(bodies.map((el) => el.getAttribute('data-tab'))).toEqual(['a1']);
  });

  it('explains itself instead of offering a dead button without a workspace', () => {
    installIpc();
    render(<WorkspaceTerminalPanel workdir="/Users/alice/local" remoteHostId={null} active />);
    // 本机路径不构成工作区 —— 说明原因，而不是给个打不开的「新建终端」。
    expect(screen.getByText('rightSidebar.terminal.noWorkspace')).toBeTruthy();
    expect(screen.queryByTestId('terminal-body')).toBeNull();
  });

  it('keeps every terminal mounted and hides all but the active one', async () => {
    installIpc();
    __setBucketForTesting('awb://alpha', {
      hydrated: true,
      tabs: [
        { id: 'a1', state: null, createdAt: 1 },
        { id: 'a2', state: null, createdAt: 2 },
      ],
      activeTabId: 'a2',
    });

    render(<WorkspaceTerminalPanel workdir="awb://alpha" remoteHostId="awb" active />);
    const bodies = await screen.findAllByTestId('terminal-body');
    // 两条都挂着（切页签不重建 xterm / 不丢 scrollback），但只有 active 那条
    // 处在可见分支里 —— 另一条被 hidden 包着。
    expect(bodies).toHaveLength(2);
    const hiddenTabs = bodies
      .filter((el) => el.closest('.hidden') !== null)
      .map((el) => el.getAttribute('data-tab'));
    expect(hiddenTabs).toEqual(['a1']);
  });

  it('hides the whole panel when it does not own the content area', async () => {
    installIpc();
    __setBucketForTesting('awb://alpha', {
      hydrated: true,
      tabs: [{ id: 'a1', state: null, createdAt: 1 }],
      activeTabId: 'a1',
    });

    render(<WorkspaceTerminalPanel workdir="awb://alpha" remoteHostId="awb" active={false} />);
    const bodies = await screen.findAllByTestId('terminal-body');
    // 面板不可见时终端仍挂载（PTY 与 xterm 保活），但整条落在 hidden 里。
    expect(bodies[0].closest('.hidden')).not.toBeNull();
  });

  it('does not add a terminal before the stored list arrives', async () => {
    // list 故意悬着不 resolve：模拟「切进一个工作区、列表还在路上」的窗口期。
    // 这段窗口里若自动补一条，真实的存量终端一到就会多出一条空的。
    const pending = new Promise(() => {});
    const ipc = installIpc();
    ipc.list.mockReturnValue(pending);

    render(<WorkspaceTerminalPanel workdir="awb://alpha" remoteHostId="awb" active />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(ipc.upsert).not.toHaveBeenCalled();
  });
});
