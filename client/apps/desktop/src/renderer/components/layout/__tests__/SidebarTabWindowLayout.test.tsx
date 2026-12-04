// @vitest-environment jsdom

// 测试价值
// - 生产入口与可观察结果:SidebarTabWindowLayout 与 main 的握手;可观察的是收到指派后把承载的页签
//   交给 Shell、页签水合在场后才报 presentation-ready、「合并回侧边栏」按当前页签交回、原生关窗
//   请求走 closeTab 关掉窗内页签,页签从桶里消失后再请 main 从窗口里摘掉。
// - Bug / 规则依据:右栏页签可单独弹成独立窗口(接入上游 #6468 的弹出部分);首份内容前不显示、
//   关窗不丢删除请求(electron-security-and-process-boundaries.md §3.1)。
// - 现有覆盖缺口:main controller 单测注入 deps,不经过 renderer 侧的握手实现。
// - 最小失败输入:单页签指派 → 水合 → 合并 / 关窗。
// - tier:unit(jsdom;Shell 以桩替,store 用真实实现 + IPC 桩)。

import { createElement, useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SidebarTabWindowAssignmentPayload } from '../../../../shared/sidebarTabWindow';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/features/device-link/useDeviceLinkRemoteProjects', () => ({
  useDeviceLinkRemoteProjects: () => undefined,
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: () => undefined,
}));
vi.mock('@/components/title-bar/WindowControls', () => ({
  WindowControls: () => null,
}));
vi.mock('@/hooks/useAppShortcut', () => ({ useAppShortcut: () => undefined }));
vi.mock('@/hooks/useCloseWindowShortcut', () => ({ useCloseShortcutShellOwner: () => undefined }));

const shellProps = vi.hoisted(() => ({ last: null as Record<string, unknown> | null }));
vi.mock('@/features/right-sidebar/RightSidebarShell', async () => {
  const store = await import('@/features/right-sidebar/store');
  return {
    RightSidebarShell: (props: {
      sessionId: string | null;
      hostedTabIds?: ReadonlySet<string>;
      onActiveTabChange?: (tabId: string | null) => void;
    }) => {
      shellProps.last = props as unknown as Record<string, unknown>;
      const { sessionId, hostedTabIds, onActiveTabChange } = props;
      useEffect(() => {
        if (sessionId) void store.ensureHydrated(sessionId);
      }, [sessionId]);
      const first = hostedTabIds ? [...hostedTabIds][0] ?? null : null;
      useEffect(() => {
        onActiveTabChange?.(first);
      }, [first, onActiveTabChange]);
      return createElement('div', { 'data-testid': 'shell-stub' });
    },
  };
});

import { SidebarTabWindowLayout } from '../SidebarTabWindowLayout';
import { _resetStore } from '@/features/right-sidebar/store';
import { __resetTabHostingForTest } from '@/features/right-sidebar/lib/tabHosting';

function makeApi() {
  const listeners = {
    assigned: [] as Array<(payload: SidebarTabWindowAssignmentPayload) => void>,
    closeRequested: [] as Array<() => void>,
    visibility: [] as Array<(payload: { visible: boolean }) => void>,
  };
  return {
    listeners,
    api: {
      getState: vi.fn(async () => ({})),
      open: vi.fn(async () => undefined),
      focus: vi.fn(async () => undefined),
      closeForTab: vi.fn(async () => undefined),
      onStateChanged: vi.fn(() => () => undefined),
      onTabReturned: vi.fn(() => () => undefined),
      getAssignment: vi.fn(async () => null),
      onAssigned: vi.fn((cb: (payload: SidebarTabWindowAssignmentPayload) => void) => {
        listeners.assigned.push(cb);
        return () => undefined;
      }),
      rendererReady: vi.fn(async () => undefined),
      presentationReady: vi.fn(async () => undefined),
      mergeBack: vi.fn(async () => undefined),
      adoptTab: vi.fn(async () => undefined),
      onCloseRequested: vi.fn((cb: () => void) => {
        listeners.closeRequested.push(cb);
        return () => {
          listeners.closeRequested = listeners.closeRequested.filter((fn) => fn !== cb);
        };
      }),
      onVisibilityChanged: vi.fn((cb: (payload: { visible: boolean }) => void) => {
        listeners.visibility.push(cb);
        return () => undefined;
      }),
    },
  };
}

function makeTabsIpc() {
  return {
    list: vi.fn(async () => ({
      tabs: [
        { id: 't1', kind: 'file-browser', state: null },
        { id: 't2', kind: 'review', state: null },
      ],
      activeTabId: 't2',
    })),
    upsert: vi.fn(async () => ({ ok: true })),
    close: vi.fn(async () => ({ ok: true })),
    setActive: vi.fn(async () => ({ ok: true })),
    reorder: vi.fn(async () => ({ ok: true })),
    onChanged: vi.fn(() => () => undefined),
  };
}

const ASSIGNMENT: SidebarTabWindowAssignmentPayload = {
  windowId: 'w1',
  sessionId: 's1',
  tabs: [{ tabId: 't1', sessionId: 's1' }],
  context: { workdir: '/repo', remoteHostId: 'awb', deviceLinkDeviceId: null },
  handoff: null,
};

describe('SidebarTabWindowLayout', () => {
  let harness: ReturnType<typeof makeApi>;
  let tabsIpc: ReturnType<typeof makeTabsIpc>;

  beforeEach(() => {
    _resetStore();
    __resetTabHostingForTest();
    shellProps.last = null;
    harness = makeApi();
    tabsIpc = makeTabsIpc();
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      platform: 'win32',
      sidebarTabWindow: harness.api,
      localDb: { rightSidebarTabs: tabsIpc },
    };
    const url = new URL(window.location.href);
    url.searchParams.set('sidebarWindow', '1');
    url.searchParams.set('sidebarTabWindow', '1');
    window.history.replaceState(null, '', url.toString());
  });

  afterEach(() => {
    cleanup();
    _resetStore();
    __resetTabHostingForTest();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('hands the assigned tab to the shell and presents only once it is hydrated', async () => {
    render(createElement(SidebarTabWindowLayout));
    expect(harness.api.rendererReady).toHaveBeenCalledOnce();
    expect(harness.api.presentationReady).not.toHaveBeenCalled();

    act(() => harness.listeners.assigned[0](ASSIGNMENT));

    await waitFor(() => expect(harness.api.presentationReady).toHaveBeenCalledOnce());
    expect([...(shellProps.last?.hostedTabIds as ReadonlySet<string>)]).toEqual(['t1']);
    // AWB 会话的上下文原样交给 Shell,面板照常按 remoteHostId 路由。
    expect(shellProps.last).toMatchObject({ sessionId: 's1', workdir: '/repo', remoteHostId: 'awb' });

    fireEvent.click(await screen.findByTestId('sidebar-tab-window-merge-back'));
    expect(harness.api.mergeBack).toHaveBeenCalledWith({ tabId: 't1', snapshot: null });
  });

  it('closes the hosted tabs on a native close request, then asks main to drop them', async () => {
    render(createElement(SidebarTabWindowLayout));
    act(() => harness.listeners.assigned[0](ASSIGNMENT));
    await waitFor(() => expect(harness.api.presentationReady).toHaveBeenCalledOnce());

    act(() => harness.listeners.closeRequested[0]());

    await waitFor(() => expect(tabsIpc.close).toHaveBeenCalledWith({ id: 't1' }));
    await waitFor(() => expect(harness.api.closeForTab).toHaveBeenCalledWith('t1'));
    // 别的页签不归本窗口,不动。
    expect(tabsIpc.close).toHaveBeenCalledTimes(1);
  });
});
