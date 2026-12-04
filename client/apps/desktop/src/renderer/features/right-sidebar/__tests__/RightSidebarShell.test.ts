// @vitest-environment jsdom
// Modified by the Kwork project.

import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AppShortcutOverrides } from '../../../../shared/appShortcuts';
import {
  BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL,
  BROWSER_COMMENT_EXIT_MODE_CHANNEL,
} from '../../../../shared/browserComment';
import { Globe, type LucideIcon } from 'lucide-react';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: () => undefined,
  remoteProjectsStore: { subscribe: () => () => {} },
}));

vi.mock('@/lib/toast', () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock('../plugins', () => ({}));

// Real guest preload and host, joined only at the Electron IPC boundary.
const commentIpc = vi.hoisted(() => ({
  listeners: new Map<string, (event: unknown, payload: unknown) => void>(),
  sendToHost: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcRenderer: {
    on: (channel: string, listener: (event: unknown, payload: unknown) => void) =>
      commentIpc.listeners.set(channel, listener),
    sendToHost: (channel: string, payload: unknown) => commentIpc.sendToHost(channel, payload),
  },
}));

// eagerSpawnAndReport 会真的 acquire 一个 <webview> 并等 dom-ready(jsdom 里永远
// 不来 → 8s 兜底),跨 session popup 用例只关心它前后的编排,所以桩掉这一个导出。
const eagerSpawnAndReport = vi.fn(async (_s: string, _t: string, _u: string) => undefined);
vi.mock('../lib/rsbBrowserBridge', async () => {
  const actual =
    await vi.importActual<typeof import('../lib/rsbBrowserBridge')>('../lib/rsbBrowserBridge');
  return {
    ...actual,
    eagerSpawnAndReport: (s: string, t: string, u: string) => eagerSpawnAndReport(s, t, u),
  };
});

import { RightSidebarShell } from '../RightSidebarShell';
import { BrowserTabBody } from '../plugins/web-browser/BrowserTabBody';
import { InlineHtmlPreview } from '../plugins/file-browser/InlineHtmlPreview';
import type { WebBrowserState } from '../plugins/web-browser';
import type { TabKindPlugin } from '../types';

type TabKindBodyProps = Parameters<TabKindPlugin['TabBody']>[0];
import { browserWebviewPool } from '../lib/browserWebviewPool';
import { _resetRsbBrowserBridgeForTests } from '../lib/rsbBrowserBridge';
import { _resetPopupRouterForTests } from '../lib/popupRouter';
import { _resetNativePopupTabsForTests } from '../lib/nativePopupTabs';
import {
  _resetSidebarCommandsForTests,
  onRequestRightSidebarVisibility,
  type SidebarVisibilityRequest,
  type SidebarVisibilityRequestOptions,
} from '../lib/sidebarCommands';
import { registerTabKind, unregisterTabKind } from '../registry';
import { _resetStore, closeTab, getBucket } from '../store';
import { toast } from '@/lib/toast';
import { writePanelCollapsed } from '@/layout/collapsePrefs';
import { CHROME_ACTIONS_GEOMETRY } from '@/components/layout/chromeActionsGeometry';

interface RightSidebarTabsIpcStub {
  list: ReturnType<typeof vi.fn>;
  upsert: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  setActive: ReturnType<typeof vi.fn>;
  reorder: ReturnType<typeof vi.fn>;
}

type RsbBrowserCommand =
  | 'go-back'
  | 'go-forward'
  | 'reload'
  | 'close-tab'
  | 'right-tab-prev'
  | 'right-tab-next';

let rsbBrowserCommandListeners: Array<(payload: { command: RsbBrowserCommand }) => void> = [];

interface RsbBrowserPopupPayloadStub {
  url: string;
  disposition: string;
  openerTabId?: string;
  openerSessionId?: string;
  nativePopupSurfaceId?: string;
}

let rsbBrowserPopupListeners: Array<(payload: RsbBrowserPopupPayloadStub) => void> = [];
let rsbNativePopupEventListeners: Array<(payload: { surfaceId: string; type: 'closed' }) => void> =
  [];
const rsbNativePopupClaim = vi.fn(async () => ({
  alive: true as const,
  snapshot: {
    url: 'about:blank',
    title: '',
    favicon: null,
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    isAudible: false,
    crash: null,
  },
}));
const rsbNativePopupClose = vi.fn(async () => ({ ok: true as const }));

function makeRightSidebarTabsIpc(): RightSidebarTabsIpcStub {
  return {
    list: vi.fn(async () => ({ tabs: [], activeTabId: null })),
    upsert: vi.fn(async () => ({ ok: true })),
    close: vi.fn(async () => ({ ok: true })),
    setActive: vi.fn(async () => ({ ok: true })),
    reorder: vi.fn(async () => ({ ok: true })),
  };
}

function installElectronApi(tabsIpc: RightSidebarTabsIpcStub): void {
  (
    window as unknown as {
      electronAPI: {
        localDb: { rightSidebarTabs: RightSidebarTabsIpcStub };
        rsbBrowserBridge: {
          setActiveSession: ReturnType<typeof vi.fn>;
          release: ReturnType<typeof vi.fn>;
          snapshot: ReturnType<typeof vi.fn>;
          onPin: ReturnType<typeof vi.fn>;
          onUnpin: ReturnType<typeof vi.fn>;
          onTabOpRequest: ReturnType<typeof vi.fn>;
          tabOpResult: ReturnType<typeof vi.fn>;
          setForeground: ReturnType<typeof vi.fn>;
          forceKill: ReturnType<typeof vi.fn>;
          onResourceEvent: ReturnType<typeof vi.fn>;
        };
        rsbNativePopup: {
          claim: typeof rsbNativePopupClaim;
          close: typeof rsbNativePopupClose;
          setBounds: ReturnType<typeof vi.fn>;
          command: ReturnType<typeof vi.fn>;
          onEvent: ReturnType<typeof vi.fn>;
        };
        gitReview: { summary: ReturnType<typeof vi.fn> };
        onRsbBrowserPopup: ReturnType<typeof vi.fn>;
        onRsbBrowserCommand: (
          callback: (payload: { command: RsbBrowserCommand }) => void,
        ) => () => void;
        appShortcuts: {
          getState: () => { platform: string; overrides: AppShortcutOverrides };
          onChanged: ReturnType<typeof vi.fn>;
        };
        platform: string;
      };
    }
  ).electronAPI = {
    localDb: { rightSidebarTabs: tabsIpc },
    rsbBrowserBridge: {
      setActiveSession: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
      snapshot: vi.fn(async () => ({ ok: true, dropped: [], kept: 0, pinnedTabIds: [] })),
      onPin: vi.fn(() => () => undefined),
      onUnpin: vi.fn(() => () => undefined),
      onTabOpRequest: vi.fn(() => () => undefined),
      tabOpResult: vi.fn(async () => undefined),
      setForeground: vi.fn(async () => undefined),
      forceKill: vi.fn(async () => undefined),
      onResourceEvent: vi.fn(() => () => undefined),
    },
    rsbNativePopup: {
      claim: rsbNativePopupClaim,
      close: rsbNativePopupClose,
      setBounds: vi.fn(async () => ({ ok: true })),
      command: vi.fn(async () => ({ ok: true })),
      onEvent: vi.fn((callback: (payload: { surfaceId: string; type: 'closed' }) => void) => {
        rsbNativePopupEventListeners.push(callback);
        return () => {
          rsbNativePopupEventListeners = rsbNativePopupEventListeners.filter(
            (cb) => cb !== callback,
          );
        };
      }),
    },
    gitReview: {
      summary: vi.fn(async () => ({
        scope: {
          sessionId: 's1',
          workdir: '/tmp/repo',
          worktreePath: '/tmp/repo',
          workingDir: '/tmp/repo',
          repoRoot: '/tmp/repo',
          branch: 'main',
          headOid: null,
          isDetached: false,
          isUnborn: false,
          source: 'worktree',
          aheadBehind: { ahead: 0, behind: 0, upstream: null, stale: true },
          disabledReason: null,
          disabledMessage: null,
          resolutionChain: [],
        },
        dirty: true,
        stagedFiles: 0,
        unstagedFiles: 1,
        untrackedFiles: 0,
        unmergedFiles: 0,
        writeDisabledReasons: [],
      })),
    },
    onRsbBrowserPopup: vi.fn((callback: (payload: RsbBrowserPopupPayloadStub) => void) => {
      rsbBrowserPopupListeners.push(callback);
      return () => {
        rsbBrowserPopupListeners = rsbBrowserPopupListeners.filter((cb) => cb !== callback);
      };
    }),
    onRsbBrowserCommand: (callback) => {
      rsbBrowserCommandListeners.push(callback);
      return () => {
        rsbBrowserCommandListeners = rsbBrowserCommandListeners.filter((cb) => cb !== callback);
      };
    },
    appShortcuts: {
      getState: () => ({ platform: 'darwin', overrides: {} }),
      onChanged: vi.fn(() => () => undefined),
    },
    platform: 'darwin',
  };
}

function dispatchShortcut(
  code: string,
  mods: Partial<{
    metaKey: boolean;
    ctrlKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
  }> = {},
): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    code,
    bubbles: true,
    cancelable: true,
    ...mods,
  });
  act(() => {
    window.dispatchEvent(event);
  });
  return event;
}

describe('RightSidebarShell empty state', () => {
  let tabsIpc: RightSidebarTabsIpcStub;

  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: vi.fn(),
    });
    _resetStore();
    _resetRsbBrowserBridgeForTests();
    _resetPopupRouterForTests();
    _resetNativePopupTabsForTests();
    rsbBrowserCommandListeners = [];
    rsbBrowserPopupListeners = [];
    rsbNativePopupEventListeners = [];
    rsbNativePopupClaim.mockClear();
    rsbNativePopupClose.mockClear();
    eagerSpawnAndReport.mockClear();
    eagerSpawnAndReport.mockImplementation(async () => undefined);
    tabsIpc = makeRightSidebarTabsIpc();
    installElectronApi(tabsIpc);
  });

  afterEach(() => {
    _resetStore();
    _resetRsbBrowserBridgeForTests();
    _resetPopupRouterForTests();
    _resetNativePopupTabsForTests();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it.each([
    { otherBrowser: false, release: 'close', away: 'task-b' },
    { otherBrowser: true, release: 'close', away: 'task-b' },
    { otherBrowser: false, release: 'evict', away: 'task-b' },
    { otherBrowser: true, release: 'evict', away: 'task-b' },
    // New-task page without a project: the shell stays mounted with no foreground session (#6485).
    { otherBrowser: false, release: 'close', away: null },
  ])('keeps a live browser connected across task switches ($otherBrowser, away: $away) until $release', async ({ otherBrowser, release, away }) => {
    Object.assign(window.electronAPI, { onRsbBrowserFocusUrlBar: () => () => undefined });
    registerTabKind({
      kind: 'web-browser',
      menu: { kind: 'web-browser', labelKey: 'browser', icon: Globe, order: 1, enabled: true },
      TabPillTitle: () => createElement('span', null, 'browser'),
      TabBody: (props: TabKindBodyProps) => createElement(BrowserTabBody, { ...props, state: props.state as WebBrowserState }),
      defaultState: () => ({ url: 'https://example.test/', title: '', favicon: null, isAudible: false }),
    });
    const entry = browserWebviewPool.acquire('browser-a');
    // jsdom has no Electron guest APIs. Keep the real pool, hook and bodies;
    // only supply the native boundary used to observe a loaded guest.
    Object.assign(entry.webview, {
      getURL: () => 'https://example.test/',
      getTitle: () => '',
      canGoBack: () => false,
      canGoForward: () => false,
      getWebContentsId: () => 101,
      setAudioMuted: () => undefined,
      executeJavaScript: async () => undefined,
    });
    if (otherBrowser) {
      const b = browserWebviewPool.acquire('browser-b');
      Object.assign(b.webview, {
        getURL: () => 'https://other.test/', getTitle: () => '',
        canGoBack: () => false, canGoForward: () => false,
        getWebContentsId: () => 102, setAudioMuted: () => undefined,
        executeJavaScript: async () => undefined,
      });
    }
    tabsIpc.list.mockImplementation(async ({ sessionId }: { sessionId: string }) => sessionId === 'task-a' ? {
      tabs: [{ id: 'browser-a', kind: 'web-browser', state: { url: 'https://example.test/' } }],
      activeTabId: 'browser-a',
    } : otherBrowser ? {
      tabs: [{ id: 'browser-b', kind: 'web-browser', state: { url: 'https://other.test/' } }],
      activeTabId: 'browser-b',
    } : { tabs: [], activeTabId: null });
    const props = { workdir: '/tmp/task-a', remoteHostId: null, isMac: true };
    const view = render(createElement(RightSidebarShell, { ...props, sessionId: 'task-a' }));
    try {
      await waitFor(() => expect(entry.wrapper.parentElement?.id).not.toBe('browser-webview-pool'));
      const slot = entry.wrapper.parentElement!;
      expect(slot.isConnected).toBe(true);
      const removedAncestors: Node[] = [];
      const observer = new MutationObserver((records) => {
        for (const record of records) for (const node of record.removedNodes) {
          if (node.contains(entry.wrapper)) removedAncestors.push(node);
        }
      });
      observer.observe(view.container, { childList: true, subtree: true });
      for (let i = 0; i < 3; i++) {
        view.rerender(createElement(RightSidebarShell, { ...props, workdir: '/tmp/task-b', sessionId: away }));
        if (away) await waitFor(() => expect(getBucket(away).hydrated).toBe(true));
        expect(entry.wrapper.parentElement).toBe(slot);
        expect(slot.isConnected).toBe(true);
        expect(slot.closest('[aria-hidden="true"]')).not.toBeNull();
        // 后台浏览器不能 display:none(webview 会成 0×0,agent 截图是空图),也不能挪出视口(不出帧,截图卡死):叠在原位、透明。
        expect(slot.closest('.hidden')).toBeNull();
        expect(slot.closest('[aria-hidden="true"]')?.className).toContain('opacity-0');
        view.rerender(createElement(RightSidebarShell, { ...props, sessionId: 'task-a' }));
        expect(entry.wrapper.parentElement).toBe(slot);
        expect(slot.closest('[aria-hidden="true"]')).toBeNull();
      }
      await act(async () => { await Promise.resolve(); });
      observer.disconnect();
      expect(removedAncestors).toHaveLength(0);
      // A's event writes to A's bucket even while B is the foreground task.
      view.rerender(createElement(RightSidebarShell, { ...props, workdir: '/tmp/task-b', sessionId: away }));
      await act(async () => {
        entry.webview.dispatchEvent(Object.assign(new Event('page-title-updated'), { title: 'A in background' }));
      });
      expect(getBucket('task-a').tabs[0].state).toMatchObject({ title: 'A in background' });
      if (otherBrowser) expect(getBucket('task-b').tabs[0].state).not.toMatchObject({ title: 'A in background' });
      if (release === 'close') {
        await act(async () => { await closeTab('task-a', 'browser-a'); });
      } else {
        act(() => { for (let i = 0; i < 5; i++) browserWebviewPool.acquire('pressure-' + i); });
      }
      expect(browserWebviewPool.peek('browser-a')).toBeNull();
      expect(entry.wrapper.isConnected).toBe(false);
      expect(slot.isConnected).toBe(false);
      if (release === 'evict') {
        view.rerender(createElement(RightSidebarShell, { ...props, sessionId: 'task-a' }));
        await waitFor(() => expect(browserWebviewPool.peek('browser-a')).not.toBeNull());
        const restored = browserWebviewPool.peek('browser-a')!;
        expect(restored.wrapper).not.toBe(entry.wrapper);
        expect(restored.webview.getAttribute('src')).toBe('https://example.test/');
        expect(browserWebviewPool.inspectTabIds().length).toBeLessThanOrEqual(5);
      }
    } finally {
      view.unmount();
      browserWebviewPool.releaseAll();
      unregisterTabKind('web-browser');
    }
  });

  it.each(['task switch', 'sidebar hide'] as const)(
    'closes the retained browser More portal on %s without restoring hidden focus',
    async (transition) => {
      Object.assign(window.electronAPI, { onRsbBrowserFocusUrlBar: () => () => undefined });
      registerTabKind({
        kind: 'web-browser',
        menu: { kind: 'web-browser', labelKey: 'browser', icon: Globe, order: 1, enabled: true },
        TabPillTitle: () => createElement('span', null, 'browser'),
        TabBody: (props: TabKindBodyProps) =>
          createElement(BrowserTabBody, { ...props, state: props.state as WebBrowserState }),
        defaultState: () => ({
          url: 'https://example.test/',
          title: '',
          favicon: null,
          isAudible: false,
        }),
      });
      const entry = browserWebviewPool.acquire('browser-a');
      // Supply only the Electron boundary; the host, menu portal and focus
      // handling are real, as in the retained-browser regression above.
      Object.assign(entry.webview, {
        getURL: () => 'https://example.test/',
        getTitle: () => '',
        canGoBack: () => false,
        canGoForward: () => false,
        getWebContentsId: () => 101,
        setAudioMuted: () => undefined,
        executeJavaScript: async () => undefined,
      });
      tabsIpc.list.mockImplementation(async ({ sessionId }: { sessionId: string }) =>
        sessionId === 'task-a'
          ? {
              tabs: [{ id: 'browser-a', kind: 'web-browser', state: { url: 'https://example.test/' } }],
              activeTabId: 'browser-a',
            }
          : { tabs: [], activeTabId: null },
      );
      const props = {
        sessionId: 'task-a',
        workdir: '/tmp/task-a',
        remoteHostId: null,
        isMac: true,
        shellVisible: true,
      };
      const view = render(createElement(RightSidebarShell, props));
      const nextTaskInput = document.createElement('input');
      document.body.append(nextTaskInput);
      try {
        await waitFor(() => expect(entry.wrapper.parentElement?.id).not.toBe('browser-webview-pool'));
        const slot = entry.wrapper.parentElement;
        let trigger = screen.getByRole('button', { name: 'rightSidebar.browser.moreTools' });
        act(() => trigger.focus());
        fireEvent.keyDown(trigger, { key: 'Enter' });
        const firstMenu = await screen.findByRole('menu');
        expect(view.container.contains(firstMenu)).toBe(false);
        fireEvent.keyDown(firstMenu, { key: 'Escape' });
        await waitFor(() => expect(firstMenu.isConnected).toBe(false));
        await waitFor(() => expect(document.activeElement).toBe(trigger));

        fireEvent.keyDown(trigger, { key: 'Enter' });
        const menu = await screen.findByRole('menu');
        // Change the task without a pointer event that could independently
        // dismiss the menu, matching keyboard task switching.
        view.rerender(createElement(
          RightSidebarShell,
          transition === 'task switch'
            ? { ...props, sessionId: 'task-b', workdir: '/tmp/task-b' }
            : { ...props, shellVisible: false },
        ));
        act(() => nextTaskInput.focus());
        await waitFor(() => expect(menu.isConnected).toBe(false));
        // Radix defers close autofocus with a zero-delay timer. Drain that
        // callback before checking that the hidden opener cannot steal focus.
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(document.activeElement).toBe(nextTaskInput);
        expect(entry.wrapper.parentElement).toBe(slot);
        expect(entry.wrapper.isConnected).toBe(true);

        view.rerender(createElement(RightSidebarShell, props));
        trigger = screen.getByRole('button', { name: 'rightSidebar.browser.moreTools' });
        expect(screen.queryByRole('menu')).toBeNull();
        expect(trigger.getAttribute('data-state')).toBe('closed');
        expect(entry.wrapper.parentElement).toBe(slot);
        fireEvent.keyDown(trigger, { key: 'Enter' });
        expect(await screen.findByRole('menu')).toBeTruthy();
      } finally {
        view.unmount();
        nextTaskInput.remove();
        browserWebviewPool.releaseAll();
        unregisterTabKind('web-browser');
      }
    },
  );

  function renderInteractionBrowser() {
    Object.assign(window.electronAPI, { onRsbBrowserFocusUrlBar: () => () => undefined });
    registerTabKind({
      kind: 'web-browser',
      menu: { kind: 'web-browser', labelKey: 'browser', icon: Globe, order: 1, enabled: true },
      TabPillTitle: () => createElement('span', null, 'browser'),
      TabBody: (props: TabKindBodyProps) =>
        createElement(BrowserTabBody, { ...props, state: props.state as WebBrowserState }),
      defaultState: () => ({ url: 'https://example.test/', title: '', favicon: null, isAudible: false }),
    });
    const entry = browserWebviewPool.acquire('browser-a');
    Object.assign(entry.webview, {
      getURL: () => 'https://example.test/', getTitle: () => '',
      canGoBack: () => false, canGoForward: () => false,
      getWebContentsId: () => 101, setAudioMuted: () => undefined,
      executeJavaScript: async () => undefined,
    });
    tabsIpc.list.mockImplementation(async ({ sessionId }: { sessionId: string }) =>
      sessionId === 'task-a'
        ? { tabs: [{ id: 'browser-a', kind: 'web-browser', state: { url: 'https://example.test/' } }], activeTabId: 'browser-a' }
        : { tabs: [], activeTabId: null },
    );
    const props = { sessionId: 'task-a', workdir: '/tmp/task-a', remoteHostId: null, isMac: true, shellVisible: true };
    const view = render(createElement(RightSidebarShell, props));
    const hide = (transition: 'task switch' | 'sidebar hide') => view.rerender(createElement(
      RightSidebarShell, transition === 'task switch'
        ? { ...props, sessionId: 'task-b', workdir: '/tmp/task-b' }
        : { ...props, shellVisible: false },
    ));
    const show = () => view.rerender(createElement(RightSidebarShell, props));
    return { entry, view, hide, show };
  }

  it.each(['task switch', 'sidebar hide'] as const)(
    'cancels retained address editing on %s without background navigation', async (transition) => {
      const { entry, view, hide, show } = renderInteractionBrowser();
      const external = document.createElement('input');
      document.body.append(external);
      try {
        await screen.findByRole('button', { name: 'https://example.test/' });
        const slot = entry.wrapper.parentElement;
        const originalSrc = entry.webview.getAttribute('src');
        fireEvent.click(screen.getByRole('button', { name: 'https://example.test/' }));
        const address = view.container.querySelector('input')!;
        await waitFor(() => expect(document.activeElement).toBe(address));
        fireEvent.change(address, { target: { value: 'https://unfinished.test/' } });
        hide(transition);
        // The real Shell transition must cancel editing by itself. jsdom does
        // not implement CSS-induced blur; native blur timing needs Chromium.
        expect(view.container.querySelector('input')).toBeNull();
        expect(getBucket('task-a').tabs[0].state).toMatchObject({ url: 'https://example.test/' });
        expect(entry.webview.getAttribute('src')).toBe(originalSrc);
        show();
        expect(view.container.querySelector('input')).toBeNull();
        expect(entry.wrapper.parentElement).toBe(slot);
        expect(entry.wrapper.isConnected).toBe(true);

        // Ordinary visible blur and explicit Enter/Ctrl+Enter remain commits.
        for (const [value, key, want] of [
          ['https://clicked.test/', 'blur', 'https://clicked.test/'],
          ['https://entered.test/', 'Enter', 'https://entered.test/'],
          ['google', 'Ctrl+Enter', 'https://www.google.com'],
        ]) {
          fireEvent.click(screen.getByRole('button', { name: (getBucket('task-a').tabs[0].state as WebBrowserState).url }));
          const input = view.container.querySelector('input')!;
          await waitFor(() => expect(document.activeElement).toBe(input));
          fireEvent.change(input, { target: { value } });
          if (key === 'blur') act(() => external.focus());
          else fireEvent.keyDown(input, { key: 'Enter', ctrlKey: key === 'Ctrl+Enter' });
          expect(getBucket('task-a').tabs[0].state).toMatchObject({ url: want });
          expect(entry.webview.getAttribute('src')).toBe(want);
        }
      } finally {
        view.unmount(); external.remove();
        browserWebviewPool.releaseAll(); unregisterTabKind('web-browser');
      }
    },
  );

  it.each(['task switch', 'sidebar hide'] as const)(
    'removes the real guest comment blocker on %s while retaining its host', async (transition) => {
      await import('../../../../preload/browserCommentPreload');
      let overlay: ShadowRoot | undefined;
      const attachShadow = Element.prototype.attachShadow;
      const shadowSpy = vi.spyOn(Element.prototype, 'attachShadow').mockImplementation(function (this: Element, init) {
        const shadow = attachShadow.call(this, init);
        if (init.mode === 'closed') overlay = shadow;
        return shadow;
      });
      const target = document.createElement('button');
      target.textContent = 'Guest target';
      document.body.append(target);
      const oldHitTest = Object.getOwnPropertyDescriptor(document, 'elementsFromPoint');
      Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => [target] });
      const { entry, view, hide, show } = renderInteractionBrowser();
      Object.assign(entry.webview, { send: (channel: string, envelope: unknown) => {
        const handler = commentIpc.listeners.get(channel);
        if (!handler) throw new Error('Missing guest command: ' + channel);
        handler({}, envelope);
      } });
      commentIpc.sendToHost.mockImplementation((channel: string, payload: unknown) => {
        entry.webview.dispatchEvent(Object.assign(new Event('ipc-message'), { channel, args: [payload] }));
      });
      try {
        await screen.findByRole('button', { name: 'https://example.test/' });
        const slot = entry.wrapper.parentElement;
        const src = entry.webview.getAttribute('src');
        fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.browser.comment' }));
        await screen.findByText('rightSidebar.browser.commentModeHint');
        const blocker = overlay!.querySelector<HTMLElement>('.blocker')!;
        const click = new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 });
        fireEvent(blocker, click);
        expect(click.defaultPrevented).toBe(true);
        const editor = await screen.findByPlaceholderText('rightSidebar.browser.commentPlaceholder');
        fireEvent.change(editor, { target: { value: 'Keep my unfinished comment' } });
        const selectionMessage = commentIpc.sendToHost.mock.calls.find(
          ([channel]) => channel === BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL,
        )!;
        hide(transition);
        await waitFor(() => expect(blocker.isConnected).toBe(false));
        // A queued selection from the old interaction must not reopen an
        // editor in the retained background host.
        act(() => commentIpc.sendToHost(...selectionMessage));
        expect(screen.queryByPlaceholderText('rightSidebar.browser.commentPlaceholder')).toBeNull();
        // Detached old blocker must have lost its capture handler as well.
        const staleClick = new MouseEvent('click', { bubbles: true, cancelable: true });
        fireEvent(blocker, staleClick);
        expect(staleClick.defaultPrevented).toBe(false);
        expect(entry.wrapper.parentElement).toBe(slot);
        expect(entry.wrapper.isConnected).toBe(true);
        expect(entry.webview.getAttribute('src')).toBe(src);
        show();
        expect(screen.queryByRole('button', { name: 'rightSidebar.browser.exitCommentMode' })).toBeNull();
        expect(screen.queryByPlaceholderText('rightSidebar.browser.commentPlaceholder')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.browser.comment' }));
        await screen.findByText('rightSidebar.browser.commentModeHint');
        fireEvent.click(overlay!.querySelector('.blocker')!, { clientX: 20, clientY: 30 });
        expect((await screen.findByPlaceholderText('rightSidebar.browser.commentPlaceholder') as HTMLTextAreaElement).value).toBe('Keep my unfinished comment');
      } finally {
        view.unmount();
        // Real preload teardown also runs after a failed red assertion.
        commentIpc.listeners.get(BROWSER_COMMENT_EXIT_MODE_CHANNEL)?.({}, { requestId: 'test-cleanup' });
        commentIpc.sendToHost.mockReset();
        shadowSpy.mockRestore(); target.remove();
        if (oldHitTest) Object.defineProperty(document, 'elementsFromPoint', oldHitTest);
        else Reflect.deleteProperty(document, 'elementsFromPoint');
        browserWebviewPool.releaseAll(); unregisterTabKind('web-browser');
      }
    },
  );


  it('cycles right sidebar tabs in strip order and wraps around', async () => {
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-file', kind: 'file-browser', state: null },
        { id: 'tab-terminal', kind: 'terminal', state: null },
      ],
      activeTabId: 'tab-terminal',
    });

    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
      }),
    );

    await waitFor(() => expect(screen.getByText('rightSidebar.tabs.kinds.terminal')).toBeTruthy());
    dispatchShortcut('BracketRight', { metaKey: true, shiftKey: true });
    await waitFor(() =>
      expect(tabsIpc.setActive).toHaveBeenCalledWith({ sessionId: 's1', id: 'tab-file' }),
    );
  });

  it('does not cycle when the shell is hidden or only one tab exists', async () => {
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-file', kind: 'file-browser', state: null },
        { id: 'tab-terminal', kind: 'terminal', state: null },
      ],
      activeTabId: 'tab-file',
    });
    const { unmount } = render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        shellVisible: false,
        isMac: true,
        unifiedTopbar: true,
      }),
    );
    await waitFor(() =>
      expect(screen.getByText('rightSidebar.tabs.kinds.fileBrowser')).toBeTruthy(),
    );
    const hiddenShortcut = dispatchShortcut('BracketRight', { metaKey: true, shiftKey: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(hiddenShortcut.defaultPrevented).toBe(true);
    expect(tabsIpc.setActive).not.toHaveBeenCalled();
    unmount();

    tabsIpc.list.mockResolvedValueOnce({
      tabs: [{ id: 'tab-file', kind: 'file-browser', state: null }],
      activeTabId: 'tab-file',
    });
    render(
      createElement(RightSidebarShell, {
        sessionId: 's2',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
      }),
    );
    await waitFor(() =>
      expect(screen.getByText('rightSidebar.tabs.kinds.fileBrowser')).toBeTruthy(),
    );
    const singleTabShortcut = dispatchShortcut('BracketRight', { metaKey: true, shiftKey: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(singleTabShortcut.defaultPrevented).toBe(true);
    expect(tabsIpc.setActive).not.toHaveBeenCalled();
  });

  it('also works in the detached sidebar window path', async () => {
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-file', kind: 'file-browser', state: null },
        { id: 'tab-terminal', kind: 'terminal', state: null },
      ],
      activeTabId: 'tab-file',
    });

    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
      }),
    );

    await waitFor(() =>
      expect(screen.getByText('rightSidebar.tabs.kinds.fileBrowser')).toBeTruthy(),
    );
    dispatchShortcut('Tab', { ctrlKey: true });
    await waitFor(() =>
      expect(tabsIpc.setActive).toHaveBeenCalledWith({ sessionId: 's1', id: 'tab-terminal' }),
    );
  });

  it('cycles tabs from a focused webview guest command', async () => {
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-file', kind: 'file-browser', state: null },
        { id: 'tab-browser', kind: 'web-browser', state: null },
      ],
      activeTabId: 'tab-browser',
    });

    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
      }),
    );

    await waitFor(() => expect(rsbBrowserCommandListeners).toHaveLength(1));
    act(() => {
      rsbBrowserCommandListeners.forEach((listener) => listener({ command: 'right-tab-next' }));
    });
    await waitFor(() =>
      expect(tabsIpc.setActive).toHaveBeenCalledWith({ sessionId: 's1', id: 'tab-file' }),
    );
  });

  it('keeps the empty guide visible and uses the mac unified topbar', async () => {
    const { container } = render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
      }),
    );

    await waitFor(() => expect(screen.getByText('rightSidebar.tabs.empty.title')).toBeTruthy());
    expect(tabsIpc.list).toHaveBeenCalledOnce();
    expect(tabsIpc.upsert).not.toHaveBeenCalled();
    expect(window.electronAPI.gitReview.summary as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
    expect(container.firstElementChild?.className).toContain('min-h-0');
    expect(container.firstElementChild?.className).toContain('overflow-hidden');
    expect(screen.queryByTestId('right-sidebar-tab-bar')).toBeNull();
    const topbar = screen.getByTestId('right-sidebar-unified-topbar');
    expect(topbar.className).toContain('h-[46px]');
    expect(topbar.className).toContain('shrink-0');
    expect(topbar.className).toContain('flex-none');
    const strip = screen.getByTestId('right-sidebar-tab-strip');
    expect(strip.className).toContain('flex-1');
    // 合并顶栏走 chip 变体:strip 垂直居中,与「+」/ 浮层按钮同一水平中线。
    expect(strip.className).toContain('items-center');
    expect(screen.getByRole('button', { name: 'rightSidebar.tabs.addAria' })).toBeTruthy();
  });

  it('keeps the traffic-light offset when reserving ChromeActions', async () => {
    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        reserveLeftChromeActions: true,
      }),
    );

    const spacer = await screen.findByTestId('right-sidebar-left-chrome-actions-spacer');
    expect(spacer.style.width).toBe(
      `${CHROME_ACTIONS_GEOMETRY.macTrafficLightLeft + CHROME_ACTIONS_GEOMETRY.clusterWidth}px`,
    );
  });

  it('adds a no-drag hit hole when the unified topbar is the rail ChromeActions owner', async () => {
    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        railChromeActionsHitHole: true,
      }),
    );

    const topbar = await screen.findByTestId('right-sidebar-unified-topbar');
    const hitHole = screen.getByTestId('right-sidebar-rail-chrome-actions-hit-hole');
    expect(topbar.contains(hitHole)).toBe(true);
    expect(hitHole.style.width).toBe(`${CHROME_ACTIONS_GEOMETRY.clusterWidth}px`);
    expect(
      (hitHole.style as CSSStyleDeclaration & { WebkitAppRegion: string }).WebkitAppRegion,
    ).toBe('no-drag');
    const spacer = screen.getByTestId('right-sidebar-rail-chrome-actions-spacer');
    expect(spacer.style.width).toBe(`${CHROME_ACTIONS_GEOMETRY.clusterWidth}px`);
    expect(
      (spacer.style as CSSStyleDeclaration & { WebkitAppRegion: string }).WebkitAppRegion,
    ).toBe('no-drag');
  });

  it('renders detach/maximize in the topbar when panel is docked left (mac M2), spacer when right or maximized', async () => {
    // 贴左:窗口右上浮层只剩折叠 toggle(恒钉窗口右上角,2026-07-09 Lizi 口径),
    // detach / maximize 是面板自属控件,必须由 Shell 顶栏右端自渲染,否则面板
    // 控件全体消失(mac 实测 bug);折叠 toggle 不下沉进面板。
    const onDetach = vi.fn();
    const onMaximize = vi.fn();
    const { unmount } = render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        panelSide: 'left',
        onDetach,
        onMaximize,
      }),
    );

    await waitFor(() => expect(screen.getByText('rightSidebar.tabs.empty.title')).toBeTruthy());
    const actions = screen.getByTestId('right-sidebar-topbar-actions');
    expect(actions).toBeTruthy();
    screen.getByRole('button', { name: 'rightSidebar.tabs.controls.detachAria' }).click();
    expect(onDetach).toHaveBeenCalledOnce();
    screen.getByRole('button', { name: 'rightSidebar.tabs.controls.maximizeAria' }).click();
    expect(onMaximize).toHaveBeenCalledOnce();
    // 折叠 toggle 不在面板顶栏(恒在 MainLayout 窗口右上浮层)。
    expect(screen.queryByRole('button', { name: 'contentHeader.collapsePanel' })).toBeNull();
    unmount();

    // 贴左 + maximize 撑满:面板成为最右 pane,浮层接管三按钮,Shell 回落 spacer。
    const { unmount: unmountMax } = render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        panelSide: 'left',
        isMaximized: true,
        onDetach,
        onMaximize,
      }),
    );
    await waitFor(() => expect(screen.getByText('rightSidebar.tabs.empty.title')).toBeTruthy());
    expect(screen.queryByTestId('right-sidebar-topbar-actions')).toBeNull();
    unmountMax();

    // 贴右(默认):按钮在 MainLayout 浮层,Shell 只渲染让位 spacer。
    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        onDetach,
        onMaximize,
      }),
    );
    await waitFor(() => expect(screen.getByText('rightSidebar.tabs.empty.title')).toBeTruthy());
    expect(screen.queryByTestId('right-sidebar-topbar-actions')).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'rightSidebar.tabs.controls.detachAria' }),
    ).toBeNull();
  });

  it('keeps the existing 36px TabBar host on Windows', async () => {
    const onCloseSidebar = vi.fn();
    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: false,
        onCloseSidebar,
        onMaximize: vi.fn(),
        onDetach: vi.fn(),
      }),
    );

    await waitFor(() => expect(screen.getByText('rightSidebar.tabs.empty.title')).toBeTruthy());
    expect(screen.queryByTestId('right-sidebar-unified-topbar')).toBeNull();
    const tabbar = screen.getByTestId('right-sidebar-tab-bar');
    expect(tabbar.className).toContain('h-[36px]');
    expect(tabbar.className).toContain('shrink-0');
    expect(tabbar.className).toContain('flex-none');
    // Win TabBar 维持 flush 变体(贴底 tab),strip 底对齐,零视觉改动。
    expect(screen.getByTestId('right-sidebar-tab-strip').className).toContain('items-end');
    const collapseButton = screen.getByRole('button', {
      name: 'rightSidebar.tabs.controls.closeAria',
    });
    collapseButton.click();
    expect(onCloseSidebar).toHaveBeenCalledOnce();
  });

  it('keeps the legacy TabBar without window controls for the detached mac window (no unifiedTopbar)', async () => {
    // SidebarWindowLayout 不传 unifiedTopbar:子窗口有自己的 50px chrome,
    // Shell 必须维持旧 36px TabBar,不能再叠一条合并顶栏(本期子窗口零改动)。
    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
      }),
    );

    await waitFor(() => expect(screen.getByText('rightSidebar.tabs.empty.title')).toBeTruthy());
    expect(screen.queryByTestId('right-sidebar-unified-topbar')).toBeNull();
    const tabbar = screen.getByTestId('right-sidebar-tab-bar');
    expect(tabbar.className).toContain('h-[36px]');
    // isMac=true → showWindowControls=false,右端不渲染窗口控件块。
    expect(screen.queryByLabelText('rightSidebar.tabs.controls.closeAria')).toBeNull();
  });

  it('fires onAllTabsClosed exactly once when the last tab is closed', async () => {
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-a', kind: 'file-browser', state: null },
        { id: 'tab-b', kind: 'terminal', state: null },
      ],
      activeTabId: 'tab-a',
    });
    const onAllTabsClosed = vi.fn();
    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        onAllTabsClosed,
      }),
    );

    await waitFor(() =>
      expect(screen.getByText('rightSidebar.tabs.kinds.fileBrowser')).toBeTruthy(),
    );
    // 关掉第一个 → 还剩 1 个,不触发(prev>0 但 now≠0)。
    await act(async () => {
      await closeTab('s1', 'tab-a');
    });
    expect(onAllTabsClosed).not.toHaveBeenCalled();
    // 关掉最后一个 → tab 数 1→0,触发一次。
    await act(async () => {
      await closeTab('s1', 'tab-b');
    });
    expect(onAllTabsClosed).toHaveBeenCalledTimes(1);
  });

  it('does not fire onAllTabsClosed for a session that is empty from the start', async () => {
    tabsIpc.list.mockResolvedValueOnce({ tabs: [], activeTabId: null });
    const onAllTabsClosed = vi.fn();
    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        onAllTabsClosed,
      }),
    );

    // hydrated 后一直是 0(从未 >0),首帧 prev===null 不触发。
    await waitFor(() => expect(screen.getByText('rightSidebar.tabs.empty.title')).toBeTruthy());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onAllTabsClosed).not.toHaveBeenCalled();
  });

  it('does not fire onAllTabsClosed when switching to an empty session', async () => {
    tabsIpc.list
      .mockResolvedValueOnce({
        tabs: [{ id: 'tab-a', kind: 'file-browser', state: null }],
        activeTabId: 'tab-a',
      })
      .mockResolvedValueOnce({ tabs: [], activeTabId: null });
    const onAllTabsClosed = vi.fn();
    const { rerender } = render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        onAllTabsClosed,
      }),
    );
    await waitFor(() =>
      expect(screen.getByText('rightSidebar.tabs.kinds.fileBrowser')).toBeTruthy(),
    );

    // 切到本就空的 s2:sessionId effect 把计数重置为 null,不应把"换到空 session"
    // 误判成"关掉最后一个 tab"。
    rerender(
      createElement(RightSidebarShell, {
        sessionId: 's2',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        onAllTabsClosed,
      }),
    );
    await waitFor(() => expect(screen.getByText('rightSidebar.tabs.empty.title')).toBeTruthy());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onAllTabsClosed).not.toHaveBeenCalled();
  });
});

describe('RightSidebarShell 跨 session popup 归属', () => {
  let tabsIpc: RightSidebarTabsIpcStub;
  let requests: Array<{
    visibility: SidebarVisibilityRequest;
    opts: SidebarVisibilityRequestOptions;
  }>;
  let unsubVisibility: () => void;

  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: vi.fn(),
    });
    _resetStore();
    _resetRsbBrowserBridgeForTests();
    _resetPopupRouterForTests();
    _resetNativePopupTabsForTests();
    _resetSidebarCommandsForTests();
    rsbBrowserCommandListeners = [];
    rsbBrowserPopupListeners = [];
    rsbNativePopupEventListeners = [];
    rsbNativePopupClaim.mockClear();
    rsbNativePopupClose.mockClear();
    eagerSpawnAndReport.mockClear();
    eagerSpawnAndReport.mockImplementation(async () => undefined);
    requests = [];
    unsubVisibility = onRequestRightSidebarVisibility((visibility, opts) => {
      requests.push({ visibility, opts });
    });
    tabsIpc = makeRightSidebarTabsIpc();
    installElectronApi(tabsIpc);
  });

  afterEach(() => {
    unsubVisibility();
    _resetSidebarCommandsForTests();
    _resetStore();
    _resetRsbBrowserBridgeForTests();
    _resetPopupRouterForTests();
    _resetNativePopupTabsForTests();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  function renderShell(): void {
    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
      }),
    );
  }

  async function emitCrossSessionPopup(): Promise<void> {
    await waitFor(() => expect(rsbBrowserPopupListeners).toHaveLength(1));
    await act(async () => {
      rsbBrowserPopupListeners[0]({
        url: 'https://accounts.example.com/oauth',
        disposition: 'foreground-tab',
        openerTabId: 'tab-opener',
        openerSessionId: 's2',
      });
      await Promise.resolve();
    });
  }

  it('把 popup 落进 opener session,并以 userInitiated:false 请求展开', async () => {
    renderShell();
    await emitCrossSessionPopup();

    await waitFor(() => expect(getBucket('s2').tabs).toHaveLength(1));
    // 当前会话 s1 不该被塞进这个 tab。
    expect(getBucket('s1').tabs).toHaveLength(0);
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0].visibility).toBe('open');
    expect(requests[0].opts.sessionId).toBe('s2');
    // popup 是 guest 页面脚本催生的,不是用户手势:detached 形态下不得 show+focus
    // 抢走用户前台(与 agent tab-op open 路径一致)。
    expect(requests[0].opts.userInitiated).toBe(false);
  });

  it('native popup claim 原始 WebContents,不再 eagerSpawn 新 webview,并响应 window.close', async () => {
    renderShell();
    await waitFor(() => expect(rsbBrowserPopupListeners).toHaveLength(1));
    await act(async () => {
      rsbBrowserPopupListeners[0]({
        url: 'about:blank',
        disposition: 'foreground-tab',
        openerTabId: 'tab-opener',
        openerSessionId: 's1',
        nativePopupSurfaceId: 'surface-oauth',
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(getBucket('s1').tabs).toHaveLength(1));
    const tab = getBucket('s1').tabs[0];
    await waitFor(() => expect(rsbNativePopupClaim).toHaveBeenCalledTimes(1));
    expect(rsbNativePopupClaim).toHaveBeenCalledWith({
      surfaceId: 'surface-oauth',
      sessionId: 's1',
      tabId: tab.id,
    });
    expect(tab.state).toMatchObject({
      url: 'about:blank',
      nativePopupSurfaceId: 'surface-oauth',
    });
    expect(eagerSpawnAndReport).not.toHaveBeenCalled();

    await act(async () => {
      for (const listener of rsbNativePopupEventListeners) {
        listener({ surfaceId: 'surface-oauth', type: 'closed' });
      }
      await Promise.resolve();
    });
    await waitFor(() => expect(getBucket('s1').tabs).toHaveLength(0));
    expect(rsbNativePopupClose).toHaveBeenCalledWith({ surfaceId: 'surface-oauth' });
  });

  it('Shell 卸载(route 切换)后 popup 仍被常驻 router 路由,不丢事件', async () => {
    // popup 订阅在窗口级常驻模块,不随 Shell 生命周期:用户离开聊天视图 / main
    // 端归属等待期间 route 切换,归属明确的 popup 照常落 opener session。
    const view = render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
      }),
    );
    await waitFor(() => expect(rsbBrowserPopupListeners).toHaveLength(1));
    view.unmount();
    // 卸载后 listener 仍在(常驻订阅不解绑)。
    expect(rsbBrowserPopupListeners).toHaveLength(1);

    await act(async () => {
      rsbBrowserPopupListeners[0]({
        url: 'https://accounts.example.com/oauth',
        disposition: 'foreground-tab',
        openerTabId: 'tab-opener',
        openerSessionId: 's2',
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(getBucket('s2').tabs).toHaveLength(1));
    await waitFor(() => expect(eagerSpawnAndReport).toHaveBeenCalledTimes(1));
  });

  it('无归属 popup 在 Shell 卸载后回落到最后已知 session(不丢弃)', async () => {
    const view = render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
      }),
    );
    await waitFor(() => expect(rsbBrowserPopupListeners).toHaveLength(1));
    view.unmount();

    await act(async () => {
      rsbBrowserPopupListeners[0]({
        url: 'https://plain.example.com/page',
        disposition: 'foreground-tab',
        // 无 openerSessionId:回落 fallback(最后看过的 s1)。
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(getBucket('s1').tabs).toHaveLength(1));
  });

  it('当前 session 的 popup 也离屏物化并请求展开(折叠侧栏下 OAuth 不再卡死)', async () => {
    // #700 之后隐藏 tab 不再首次物化:当前 session 侧栏折叠时 Shell 挂着但
    // shellVisible=false,popup tab 若只靠 TabBody 出生 webview,授权页永远不
    // 开始加载。popup 路径必须无条件 eagerSpawn,并对当前 session 发展开请求
    // (折叠时展开;已展开 no-op)。
    renderShell();
    await waitFor(() => expect(rsbBrowserPopupListeners).toHaveLength(1));
    await act(async () => {
      rsbBrowserPopupListeners[0]({
        url: 'https://accounts.example.com/oauth',
        disposition: 'foreground-tab',
        openerTabId: 'tab-opener',
        openerSessionId: 's1', // 归属就是当前 session
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(getBucket('s1').tabs).toHaveLength(1));
    await waitFor(() => expect(eagerSpawnAndReport).toHaveBeenCalledTimes(1));
    expect(eagerSpawnAndReport).toHaveBeenCalledWith(
      's1',
      getBucket('s1').tabs[0].id,
      'https://accounts.example.com/oauth',
    );
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0].visibility).toBe('open');
    expect(requests[0].opts.sessionId).toBe('s1');
    expect(requests[0].opts.userInitiated).toBe(false);
  });

  it('物化期间 tab 已被关掉时,不再请求展开(否则把"收起"翻回"展开")', async () => {
    // OAuth callback 页可能在 dom-ready 前就 window.close():guest 自关路径会关掉
    // 最后一个 tab 并请求收起侧栏,此处若无条件再请求 open,用户切回该 session
    // 只会看到一个空侧栏。
    eagerSpawnAndReport.mockImplementation(async (sessionId: string, tabId: string) => {
      await closeTab(sessionId, tabId);
    });

    renderShell();
    await emitCrossSessionPopup();

    await waitFor(() => expect(eagerSpawnAndReport).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(getBucket('s2').tabs).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });
});

describe('RightSidebarShell add-tab failure toast', () => {
  const toastError = vi.mocked(toast.error);
  let tabsIpc: RightSidebarTabsIpcStub;

  beforeEach(() => {
    toastError.mockClear();
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: vi.fn(),
    });
    _resetStore();
    _resetRsbBrowserBridgeForTests();
    _resetPopupRouterForTests();
    _resetNativePopupTabsForTests();
    _resetSidebarCommandsForTests();
    rsbBrowserCommandListeners = [];
    rsbBrowserPopupListeners = [];
    rsbNativePopupEventListeners = [];
    rsbNativePopupClaim.mockClear();
    rsbNativePopupClose.mockClear();
    eagerSpawnAndReport.mockClear();
    eagerSpawnAndReport.mockImplementation(async () => undefined);
    tabsIpc = makeRightSidebarTabsIpc();
    installElectronApi(tabsIpc);
  });

  afterEach(() => {
    _resetSidebarCommandsForTests();
    _resetStore();
    _resetRsbBrowserBridgeForTests();
    _resetPopupRouterForTests();
    _resetNativePopupTabsForTests();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  // 'terminal' kind 在本仓 handleAdd 里被特殊处理(走 createTerminal,不进
  // RSB store 的 addTab,见 RightSidebarShell.tsx 的注释「终端不是 RSB 页签」),
  // 不会触发这里要测的 toast 路径,所以用普通走 addTab 的 kind 注册测试插件。
  function renderShellWithFileBrowserKind(): void {
    registerTabKind({
      kind: 'file-browser',
      menu: {
        kind: 'file-browser',
        labelKey: 'rightSidebar.tabs.kinds.fileBrowser',
        icon: (() => null) as unknown as LucideIcon,
        order: 1,
        enabled: true,
      },
      TabPillTitle: () => createElement('span'),
      TabBody: () => createElement('div'),
      defaultState: () => null,
    });
    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        shellVisible: true,
        isMac: true,
      }),
    );
  }

  it.each([
    ['RIGHT_SIDEBAR_TOO_MANY_TABS', 'ipcError.RIGHT_SIDEBAR_TOO_MANY_TABS'],
    ['RIGHT_SIDEBAR_STATE_TOO_LARGE', 'ipcError.RIGHT_SIDEBAR_STATE_TOO_LARGE'],
    ['RIGHT_SIDEBAR_UNKNOWN_KIND', 'ipcError.RIGHT_SIDEBAR_UNKNOWN_KIND'],
  ])('toasts the %s message when addTab fails', async (code, expectedKey) => {
    tabsIpc.upsert.mockRejectedValueOnce(new Error(`[${code}] tab rejected`));
    try {
      renderShellWithFileBrowserKind();
      await waitFor(() => expect(tabsIpc.list).toHaveBeenCalledWith({ sessionId: 's1' }));
      const addButton = screen.getByRole('button', { name: 'rightSidebar.tabs.addAria' });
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
      });
      fireEvent.pointerDown(addButton, { button: 0, ctrlKey: false });
      fireEvent.click(screen.getByRole('menuitem', { name: 'rightSidebar.tabs.kinds.fileBrowser' }));
      await waitFor(() => expect(toastError).toHaveBeenCalledWith(expectedKey));
    } finally {
      unregisterTabKind('file-browser');
    }
  });

  it('falls back to the generic addFailed toast for uncoded errors', async () => {
    tabsIpc.upsert.mockRejectedValueOnce(new Error('boom'));
    try {
      renderShellWithFileBrowserKind();
      await waitFor(() => expect(tabsIpc.list).toHaveBeenCalledWith({ sessionId: 's1' }));
      const addButton = screen.getByRole('button', { name: 'rightSidebar.tabs.addAria' });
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
      });
      fireEvent.pointerDown(addButton, { button: 0, ctrlKey: false });
      fireEvent.click(screen.getByRole('menuitem', { name: 'rightSidebar.tabs.kinds.fileBrowser' }));
      await waitFor(() => expect(toastError).toHaveBeenCalledWith('rightSidebar.tabs.addFailed'));
    } finally {
      unregisterTabKind('file-browser');
    }
  });
});

// 测试价值
// - 生产入口与可观察结果:RightSidebarShell 读 sidebarTabWindowState 镜像 / hostedTabIds;可观察的是
//   主窗侧栏不画已弹出的页签、任务激活位从被弹出的页签落到侧栏里看得见的页签;页签独立窗口
//   形态只画指派给它的页签、点页签不写任务激活位、「+」菜单不提供工作区终端。
// - Bug / 规则依据:右栏页签可单独弹成独立窗口(接入上游 #6468 的弹出部分);激活位留在被弹出的
//   页签上会让主窗 ⌘W / 切页签快捷键作用到已经不在侧栏里的页签。
// - 现有覆盖缺口:原用例只有单宿主(整栏内嵌 / 整栏子窗口)。
// - 最小失败输入:两页签会话,激活的那个已弹出。
// - tier:unit(jsdom)。
describe('RightSidebarShell popped-out tabs', () => {
  let tabsIpc: RightSidebarTabsIpcStub;
  let popped: typeof import('@/lib/sidebarTabWindowState');

  beforeEach(async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: vi.fn(),
    });
    _resetStore();
    _resetRsbBrowserBridgeForTests();
    _resetPopupRouterForTests();
    _resetNativePopupTabsForTests();
    rsbBrowserCommandListeners = [];
    tabsIpc = makeRightSidebarTabsIpc();
    installElectronApi(tabsIpc);
    popped = await import('@/lib/sidebarTabWindowState');
    popped.__resetSidebarTabWindowsStateForTest();
  });

  afterEach(() => {
    _resetStore();
    _resetRsbBrowserBridgeForTests();
    _resetPopupRouterForTests();
    _resetNativePopupTabsForTests();
    popped.__resetSidebarTabWindowsStateForTest();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('hides popped-out tabs in the sidebar and moves the task marker to a visible tab', async () => {
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-file', kind: 'file-browser', state: null },
        { id: 'tab-review', kind: 'review', state: null },
      ],
      activeTabId: 'tab-review',
    });
    popped.__setSidebarTabWindowsStateForTest({
      'tab-review': { windowId: 'w1', sessionId: 's1', open: true },
    });
    const onDetachTab = vi.fn();
    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        unifiedTopbar: true,
        onDetachTab,
      }),
    );

    await waitFor(() =>
      expect(screen.getByText('rightSidebar.tabs.kinds.fileBrowser')).toBeTruthy(),
    );
    expect(screen.queryByText('rightSidebar.tabs.kinds.review')).toBeNull();
    await waitFor(() =>
      expect(tabsIpc.setActive).toHaveBeenCalledWith({ sessionId: 's1', id: 'tab-file' }),
    );

    // 右键看得见的页签:可以弹出,也可以搬进那扇已弹出的窗口(同任务)。
    fireEvent.contextMenu(screen.getByText('rightSidebar.tabs.kinds.fileBrowser'));
    fireEvent.click(screen.getByTestId('right-sidebar-tab-move-window-w1'));
    expect(onDetachTab).toHaveBeenCalledWith('tab-file', 'w1');
  });

  it('renders only the hosted tabs in a tab window and keeps activation local', async () => {
    tabsIpc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-file', kind: 'file-browser', state: null },
        { id: 'tab-review', kind: 'review', state: null },
        { id: 'tab-web', kind: 'web-browser', state: null },
      ],
      activeTabId: 'tab-file',
    });
    const onActiveTabChange = vi.fn();
    render(
      createElement(RightSidebarShell, {
        sessionId: 's1',
        workdir: '/tmp/repo',
        remoteHostId: null,
        isMac: true,
        hostsBottomDock: false,
        hostedTabIds: new Set(['tab-review', 'tab-web']),
        onActiveTabChange,
      }),
    );

    await waitFor(() => expect(screen.getByText('rightSidebar.tabs.kinds.review')).toBeTruthy());
    expect(screen.getByText('rightSidebar.tabs.kinds.browser')).toBeTruthy();
    expect(screen.queryByText('rightSidebar.tabs.kinds.fileBrowser')).toBeNull();
    // 激活位只在窗口本地:缺省落到最后一个承载的页签,点页签不写任务桶。
    await waitFor(() => expect(onActiveTabChange).toHaveBeenLastCalledWith('tab-web'));
    fireEvent.click(screen.getByText('rightSidebar.tabs.kinds.review'));
    await waitFor(() => expect(onActiveTabChange).toHaveBeenLastCalledWith('tab-review'));
    expect(tabsIpc.setActive).not.toHaveBeenCalled();
    // 页签独立窗口没有空页签引导。
    expect(screen.queryByText('rightSidebar.tabs.empty.title')).toBeNull();
  });
});
