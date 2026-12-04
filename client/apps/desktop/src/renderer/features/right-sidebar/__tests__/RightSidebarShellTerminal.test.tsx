// @vitest-environment jsdom
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 终端与右侧栏的接线：终端页签进 RSB 的页签行，渲染体进内容区，两者由
 * 「内容区归谁」这一个开关决定。
 *
 * 这层单独测的原因：`WorkspaceTerminalTabs` 与 `WorkspaceTerminalPanel` 各自的
 * 用例都只验证自己画对了，而这里坏起来是**接线**坏 —— 页签画在了一行却没有渲染体、
 * 或者终端占着内容区时 RSB 内容没被藏起来（用户点 Subagent 看到的还是终端）。
 */

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: () => undefined,
  remoteProjectsStore: { subscribe: () => () => {} },
}));

vi.mock('../plugins', () => ({}));

vi.mock('../lib/rsbBrowserBridge', async () => {
  const actual =
    await vi.importActual<typeof import('../lib/rsbBrowserBridge')>('../lib/rsbBrowserBridge');
  return { ...actual, eagerSpawnAndReport: vi.fn(async () => undefined) };
});

vi.mock('@/kwork-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: () => [],
}));

// 终端渲染体（xterm + PTY 桥）与本用例无关 —— 换成一个带 workdir 标记的元素，
// 用来断言"渲染体挂在了哪一个工作区上"。
vi.mock('@/features/workspace-terminal/TerminalTabBody', () => ({
  TerminalTabBody: ({ ctx }: { ctx: { tabId: string; workdir: string } }) => (
    <div data-testid="terminal-body" data-tab={ctx.tabId} data-workdir={ctx.workdir} />
  ),
}));

import { RightSidebarShell } from '../RightSidebarShell';
import { _resetStore as resetRsbStore } from '../store';
import { _resetSidebarCommandsForTests } from '../lib/sidebarCommands';
import { _resetRsbBrowserBridgeForTests } from '../lib/rsbBrowserBridge';
import { _resetPopupRouterForTests } from '../lib/popupRouter';
import { _resetNativePopupTabsForTests } from '../lib/nativePopupTabs';
import {
  _resetStore as resetTerminalStore,
  __setBucketForTesting,
} from '@/features/workspace-terminal/store';
import { __resetTerminalDockForTesting } from '@/features/workspace-terminal/useTerminalDock';

const AWB_WORKDIR = 'awb://alpha';

let terminalIpc: {
  list: ReturnType<typeof vi.fn>;
  upsert: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  setActive: ReturnType<typeof vi.fn>;
  reorder: ReturnType<typeof vi.fn>;
};

let rsbTabsIpc: {
  list: ReturnType<typeof vi.fn>;
  upsert: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  setActive: ReturnType<typeof vi.fn>;
  reorder: ReturnType<typeof vi.fn>;
};

function installElectronApi(): void {
  terminalIpc = {
    list: vi.fn(async () => ({ tabs: [], activeTabId: null })),
    upsert: vi.fn(async () => ({ ok: true })),
    close: vi.fn(async () => ({ ok: true })),
    setActive: vi.fn(async () => ({ ok: true })),
    reorder: vi.fn(async () => ({ ok: true })),
  };
  const noop = vi.fn(async () => undefined);
  const off = vi.fn(() => () => undefined);
  rsbTabsIpc = {
    list: vi.fn(async () => ({ tabs: [], activeTabId: null })),
    upsert: noop,
    close: noop,
    setActive: noop,
    reorder: noop,
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    localDb: {
      rightSidebarTabs: rsbTabsIpc,
      workspaceTerminalTabs: terminalIpc,
    },
    terminal: {
      getDock: vi.fn(async () => 'sidebar'),
      setDock: noop,
      dispose: noop,
    },
    rsbBrowserBridge: {
      setActiveSession: noop,
      release: noop,
      snapshot: vi.fn(async () => ({ ok: true, dropped: [], kept: 0, pinnedTabIds: [] })),
      onPin: off,
      onUnpin: off,
      onTabOpRequest: off,
      tabOpResult: noop,
      setForeground: noop,
      forceKill: noop,
      onResourceEvent: off,
    },
    onRsbBrowserPopup: vi.fn(() => () => undefined),
    onRsbBrowserCommand: vi.fn(() => () => undefined),
    appShortcuts: {
      getState: () => ({ platform: 'darwin', overrides: {} }),
      onChanged: vi.fn(() => () => undefined),
    },
    platform: 'darwin',
  };
}

function renderShell(props: Record<string, unknown> = {}): void {
  render(
    createElement(RightSidebarShell, {
      sessionId: 's1',
      workdir: AWB_WORKDIR,
      remoteHostId: 'awb',
      isMac: true,
      unifiedTopbar: true,
      ...props,
    }),
  );
}

beforeEach(() => {
  // jsdom 没有 Element.prototype.scrollTo，而 active 页签挂载时会把自身滚进容器视口
  // （TabBar 的 scrollTabIntoContainerView）—— 缺这个方法会让整棵树在 effect 里抛，
  // 后续断言只会看到空 DOM。
  Element.prototype.scrollTo ??= () => {};
  installElectronApi();
  resetRsbStore();
  resetTerminalStore();
  __resetTerminalDockForTesting();
  _resetRsbBrowserBridgeForTests();
  _resetPopupRouterForTests();
  _resetNativePopupTabsForTests();
  _resetSidebarCommandsForTests();
});

afterEach(() => {
  cleanup();
  _resetSidebarCommandsForTests();
  resetRsbStore();
  _resetRsbBrowserBridgeForTests();
  _resetPopupRouterForTests();
  _resetNativePopupTabsForTests();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('RightSidebarShell × 工作区终端', () => {
  it('shows no terminal pills when the workspace has none', async () => {
    // 没有终端的会话，页签行必须与改造前完全一样 —— 多出一段空白页签区会被当成
    // 「这里本来有个东西被我弄丢了」。
    renderShell();
    await waitFor(() => expect(screen.queryByTestId('right-sidebar-unified-topbar')).toBeTruthy());
    expect(screen.queryByTestId('workspace-terminal-tabs')).toBeNull();
  });

  it('renders terminal pills in the same row as the RSB tabs', async () => {
    __setBucketForTesting(AWB_WORKDIR, {
      hydrated: true,
      tabs: [{ id: 'wst_1', state: null, createdAt: 1 }],
      activeTabId: 'wst_1',
    });
    renderShell();

    const strip = await screen.findByTestId('right-sidebar-tab-strip');
    const group = await screen.findByTestId('workspace-terminal-tabs');
    // 终端页签真的在 RSB 那条横滑容器里（"同级"是结构事实，不是看起来像）。
    expect(strip.contains(group)).toBe(true);
  });

  it('creates another terminal from the add menu while one already exists', async () => {
    __setBucketForTesting(AWB_WORKDIR, {
      hydrated: true,
      tabs: [{ id: 'wst_1', state: null, createdAt: 1 }],
      activeTabId: 'wst_1',
    });
    renderShell();

    // 「+」菜单是添加页签的入口，菜单里的「终端」必须真的再开一条 —— 做成"有就切
    // 过去"会让工作区已有终端时点它毫无变化，用户开不出第二条。
    //
    // jsdom 没有布局：AddTabDropdown 定位时读到 0×0 的 anchor 会当场自我关闭，所以要
    // 先把「+」wrapper 的 rect 立起来，菜单才真的展开（与 TabBar.test.tsx 同款做法）。
    const addButton = await screen.findByRole('button', { name: 'rightSidebar.tabs.addAria' });
    vi.spyOn(addButton.parentElement as HTMLElement, 'getBoundingClientRect').mockReturnValue({
      x: 20,
      y: 20,
      top: 20,
      right: 44,
      bottom: 44,
      left: 20,
      width: 24,
      height: 24,
      toJSON: () => ({}),
    } as DOMRect);
    // 「+」是 Radix DropdownMenu 的触发器，按下指针即打开。
    fireEvent.pointerDown(addButton, { button: 0, ctrlKey: false });
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'rightSidebar.tabs.kinds.terminal' }),
    );

    await waitFor(() => expect(terminalIpc.upsert).toHaveBeenCalledTimes(1));
    const created = terminalIpc.upsert.mock.calls[0][0] as { id: string; workspaceKey: string };
    expect(created.workspaceKey).toBe(AWB_WORKDIR);
    // 新建的是**另一条**，不是把已有那条重新激活。
    expect(created.id).not.toBe('wst_1');
    // 建完立刻切过去，用户点完就看得到新终端。
    expect(terminalIpc.setActive).toHaveBeenCalledWith({
      workspaceKey: AWB_WORKDIR,
      id: created.id,
    });
  });

  it('keeps the empty-state terminal entry at "open", not "create"', async () => {
    // 空面板里的「打开终端」是"让我看到终端"：工作区已经有终端时，它只把那条显示出来，
    // 不该再建一条把人的视线顶掉。
    __setBucketForTesting(AWB_WORKDIR, {
      hydrated: true,
      tabs: [{ id: 'wst_1', state: null, createdAt: 1 }],
      activeTabId: 'wst_1',
    });
    renderShell();

    // 空状态那一行的可访问名是「标题 + 副标题」拼起来的，所以按前缀匹配。
    fireEvent.click(
      await screen.findByRole('button', { name: /rightSidebar\.tabs\.empty\.openTerminal/ }),
    );

    await waitFor(() => expect(screen.queryByTestId('workspace-terminal-tabs')).toBeTruthy());
    expect(terminalIpc.upsert).not.toHaveBeenCalled();
  });

  it('drops the RSB highlight while the terminal owns the content area', async () => {
    rsbTabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-file', kind: 'file-browser', state: null },
        { id: 'tab-review', kind: 'review', state: null },
      ],
      activeTabId: 'tab-file',
    });
    __setBucketForTesting(AWB_WORKDIR, {
      hydrated: true,
      tabs: [{ id: 'wst_1', state: null, createdAt: 1 }],
      activeTabId: 'wst_1',
    });
    renderShell();

    // 先看 RSB：文件浏览器是当前那个，所以它带选中标记。
    const filePill = await waitFor(() => {
      const row = document.querySelector('[data-sortable-id="tab-file"]');
      const pill = row?.querySelector('[data-active]');
      expect(pill).toBeTruthy();
      return pill as HTMLElement;
    });
    expect(filePill.getAttribute('data-active')).toBe('');

    // 切去看终端：同一时刻只能有一个"用户正看着"的页签，文件浏览器必须灭掉。
    const group = await screen.findByTestId('workspace-terminal-tabs');
    fireEvent.click(group.querySelectorAll('button')[0]);

    await waitFor(() =>
      expect(document.querySelector('[data-sortable-id="tab-file"] [data-active]')).toBeNull(),
    );
    // 终端那条接上标记，且内容区确实归了终端。
    expect(group.querySelector('[data-active]')).toBeTruthy();
    expect(screen.getByTestId('terminal-body').closest('.hidden')).toBeNull();
    // RSB 内容让位给终端时不 display:none(内置浏览器要保留尺寸供 agent 截图),而是挪到可视区外。
    let terminalHost = screen.getByTestId('terminal-body').parentElement as HTMLElement;
    while (terminalHost.parentElement && !terminalHost.parentElement.className.includes('bg-[var(--panel-bg)]')) {
      terminalHost = terminalHost.parentElement;
    }
    const rsbContent = terminalHost.previousElementSibling as HTMLElement;
    expect(rsbContent.className.split(' ')).not.toContain('hidden');
    expect(rsbContent.className).toContain('opacity-0');
  });

  it('restores the RSB highlight when a terminal is no longer shown', async () => {
    rsbTabsIpc.list.mockResolvedValueOnce({
      tabs: [{ id: 'tab-file', kind: 'file-browser', state: null }],
      activeTabId: 'tab-file',
    });
    __setBucketForTesting(AWB_WORKDIR, {
      hydrated: true,
      tabs: [{ id: 'wst_1', state: null, createdAt: 1 }],
      activeTabId: 'wst_1',
    });
    renderShell();

    const group = await screen.findByTestId('workspace-terminal-tabs');
    fireEvent.click(group.querySelectorAll('button')[0]);
    await waitFor(() =>
      expect(document.querySelector('[data-sortable-id="tab-file"] [data-active]')).toBeNull(),
    );

    // 点回那个 RSB 页签：内容区还给它，选中标记也要回来（store 里的 active 没被改过，
    // 只是终端占位期间不参与高亮）。
    fireEvent.click(document.querySelector('[data-sortable-id="tab-file"] button') as HTMLElement);
    await waitFor(() =>
      expect(document.querySelector('[data-sortable-id="tab-file"] [data-active]')).toBeTruthy(),
    );
    expect(group.querySelector('[data-active]')).toBeNull();
  });

  it('keeps the RSB content visible until a terminal is actually shown', async () => {
    __setBucketForTesting(AWB_WORKDIR, {
      hydrated: true,
      tabs: [{ id: 'wst_1', state: null, createdAt: 1 }],
      activeTabId: 'wst_1',
    });
    renderShell();

    const body = await screen.findByTestId('terminal-body');
    // 只挂载、未激活：终端渲染体已经在（PTY 保活），但内容区仍归 RSB。
    expect(body.closest('.hidden')).not.toBeNull();
  });

  it('leaves terminal pills to the bottom bar when the dock preference is bottom', async () => {
    __setBucketForTesting(AWB_WORKDIR, {
      hydrated: true,
      tabs: [{ id: 'wst_1', state: null, createdAt: 1 }],
      activeTabId: 'wst_1',
    });
    // 停靠偏好是持久化的（main 侧 terminal-prefs.json）——壳子从 IPC 读到它之后，
    // 这条行上就不该再画终端页签：那一份归底部横条，同一组页签画两遍用户分不清
    // 点哪个才是"切过去"。
    (window.electronAPI.terminal.getDock as ReturnType<typeof vi.fn>).mockResolvedValue('bottom');
    renderShell({ hostsBottomDock: true });

    await waitFor(() => expect(screen.queryByTestId('workspace-terminal-tabs')).toBeNull());
  });

  it('keeps the terminal pills on the row when this host has no bottom bar', async () => {
    __setBucketForTesting(AWB_WORKDIR, {
      hydrated: true,
      tabs: [{ id: 'wst_1', state: null, createdAt: 1 }],
      activeTabId: 'wst_1',
    });
    // 独立子窗口没有底部横条：停靠偏好即使停在 bottom 也要按右栏挂，否则那个
    // 窗口里终端无处可挂，入口点了没反应。
    (window.electronAPI.terminal.getDock as ReturnType<typeof vi.fn>).mockResolvedValue('bottom');
    renderShell({ hostsBottomDock: false });

    expect(await screen.findByTestId('workspace-terminal-tabs')).toBeTruthy();
  });
});
