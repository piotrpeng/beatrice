// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../../query/client';
import { chatListOptions } from '../../query/queries';
import { useTeamGlobalShortcuts } from '../../useTeamShortcut';
import { getAppShortcutPlatform } from '@/lib/appShortcutStore';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() }));

vi.mock('react-virtuoso', () => import('../../../../../test/vitest/react-virtuoso-stub'));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }),
  useOptionalConfirmDialog: () => ({ confirm: vi.fn(async () => true) }),
}));
vi.mock('@/components/settings/QuotaRetrySection', () => ({ QuotaRetrySection: () => null }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('../../nav', async (orig) => ({ ...(await orig<typeof import('../../nav')>()), useTeamSpaceId: () => 's1' }));
vi.mock('../../api', async (orig) => ({ ...(await orig<typeof import('../../api')>()), teamApi: api }));

import { resetCommentDraftsForTest } from '../../comments/drafts';
import { PreferencesSettings } from '../../pages/settings/PreferencesSettings';
import { SpaceCatalogProvider } from '../../issues/catalog';
import { Tooltip } from '@/components/ui/tooltip';
import { FloatingChat, TeamQuickChatActions } from '../FloatingChat';
import {
  isFloatingChatRouteSuppressed,
  resetFloatingChatForTest,
  setAskDockOpen,
  setFloatingChatEmployee,
  setFloatingChatEnabled,
  setFloatingChatOpen,
  useFloatingChatEmployee,
  useFloatingChatState,
} from '../floatingChatStore';
import type { TeamChat } from '../model';
import { defaultChatEmployee } from '../useChatData';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects ??= () => [];
  proto.getBoundingClientRect ??= () => rect;
}

const chat = (id: string, extra: Partial<TeamChat> = {}): TeamChat => ({
  id, space_id: 's1', employee_id: 'e1', employee_name: 'Eve', employee_archived: false,
  can_invoke: true, user_id: 'u1', title: `Chat ${id}`, project_id: null, issue_id: null, status: 'active', pinned: false,
  pinned_at: null, has_unread: false, unread_count: 0, last_message: null, created_at: '2026-10-01T00:00:00Z',
  updated_at: '2026-10-01T00:00:00Z', ...extra,
});
const emp = { id: 'e1', name: 'Eve', avatar: '', engine: 'codex', can_invoke: true, archived_at: null, description: '', starters: [], system_key: null };
const emp2 = { ...emp, id: 'e2', name: 'Max', engine: 'claude' };

const LAST_CHAT = 'kwork.team.floatingChat.last:s1';
const LAST_EMPLOYEE = 'team-chat-last-employee:s1';

function serve(extra: Record<string, unknown> = {}) {
  const routes: Record<string, unknown> = {
    '/team/v1/spaces/s1/employees?include_archived=true': [emp, emp2],
    '/team/v1/spaces/s1/projects': [],
    '/team/v1/spaces/s1/chats?status=active': [],
    '/team/v1/spaces/s1/chats/pending': [],
    '/team/v1/spaces/s1/chats/unread-count': { count: 0, by_chat: {} },
    '/team/v1/spaces/s1/statuses': [],
    '/team/v1/spaces/s1/labels': [],
    '/team/v1/spaces/s1/properties': [],
    '/team/v1/spaces/s1/members': [],
    '/team/v1/spaces/s1/squads': [],
    '/team/v1/spaces/s1/squads?include_archived=true': [],
    '/team/v1/spaces/s1/assignee-frequency': [],
    ...extra,
  };
  api.get.mockImplementation(async (path: string) => {
    if (path in routes) return routes[path];
    if (path.endsWith('/interactions')) return { interactions: [], generation: 'g1', revision: 0 };
    if (path.startsWith('/team/v1/runs/')) return [];
    throw new Error(`unexpected ${path}`);
  });
}

function FloatingChatWithShortcuts() {
  useTeamGlobalShortcuts('s1');
  return <FloatingChat />;
}

function renderAt(url: string) {
  // 应用根上有 Tooltip.Provider；发送中出现的按钮提示要它
  return render(
    <Tooltip.Provider>
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route path="/team/:spaceId/*" element={<SpaceCatalogProvider><FloatingChatWithShortcuts /></SpaceCatalogProvider>} />
        </Routes>
      </MemoryRouter>
    </Tooltip.Provider>,
  );
}
const fab = () => document.querySelector('[data-floating-chat="fab"]');
const panel = () => document.querySelector('[data-floating-chat="panel"], [data-floating-chat="drawer"]');

beforeEach(() => {
  teamQueryClient.clear();
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  vi.stubGlobal('electronAPI', {
    ...window.electronAPI,
    team: {
      retainConversation: vi.fn(async () => undefined),
      replayConversation: vi.fn(async () => ({
        generation: 'g1', revision: 0, next_cursor: 0, high_watermark: 0,
        events: [], anchors: [], media: [], visibleRunIds: [], turnChangeSets: [],
      })),
    },
  });
  Element.prototype.scrollIntoView ??= () => {};
  for (const fn of Object.values(api)) fn.mockReset();
  api.post.mockResolvedValue({}); // 打开对话会发已读回执，默认成功
  localStorage.clear();
  resetCommentDraftsForTest();
  resetFloatingChatForTest();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('floating chat visibility', () => {
  it('「对话」页（含子路径）不出，其他 Team 页面出', () => {
    expect(isFloatingChatRouteSuppressed('/team/s1/chat', '/team/s1/chat')).toBe(true);
    expect(isFloatingChatRouteSuppressed('/team/s1/chat/abc', '/team/s1/chat')).toBe(true);
    expect(isFloatingChatRouteSuppressed('/team/s1/chats-archive', '/team/s1/chat')).toBe(false);
    expect(isFloatingChatRouteSuppressed('/team/s1/issues', '/team/s1/chat')).toBe(false);
    serve();
    renderAt('/team/s1/issues');
    expect(fab()).toBeTruthy();
    cleanup();
    renderAt('/team/s1/chat');
    expect(fab()).toBeNull();
    expect(panel()).toBeNull();
  });

  it('任务详情的「问员工」开着时浮钮和面板都不出，它一开浮动面板就收起', () => {
    serve();
    renderAt('/team/s1/issues');
    act(() => setFloatingChatOpen(true));
    expect(panel()).toBeTruthy();
    act(() => setAskDockOpen(true));
    expect(panel()).toBeNull();
    expect(fab()).toBeNull();
    act(() => setAskDockOpen(false));
    expect(fab()).toBeTruthy(); // 收起了，不是还开着
    expect(panel()).toBeNull();
  });

  it('设置里关掉就不渲染，开着的面板一并收起；偏好存本机，重读后仍是关', () => {
    serve();
    renderAt('/team/s1/issues');
    act(() => setFloatingChatOpen(true));
    act(() => setFloatingChatEnabled(false));
    expect(fab()).toBeNull();
    expect(panel()).toBeNull();
    resetFloatingChatForTest();
    cleanup();
    renderAt('/team/s1/issues');
    expect(fab()).toBeNull();
    act(() => setFloatingChatEnabled(true));
    expect(fab()).toBeTruthy();
  });

  it('设置页「显示右下角对话按钮」开关写进同一份偏好，默认开', () => {
    function Probe() {
      return <span data-testid="enabled">{String(useFloatingChatState().enabled)}</span>;
    }
    render(
      <MemoryRouter>
        <PreferencesSettings />
        <Probe />
      </MemoryRouter>,
    );
    const sw = screen.getByRole('switch', { name: 'floating.setting' });
    expect(sw.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(sw);
    expect(screen.getByTestId('enabled').textContent).toBe('false');
    expect(localStorage.getItem('kwork.team.floatingChat.enabled')).toBe('0');
  });

  it('uses the shared actor picker to search and choose a shortcut assistant, then restore automatic selection', async () => {
    serve();
    render(<MemoryRouter><SpaceCatalogProvider><PreferencesSettings /></SpaceCatalogProvider></MemoryRouter>);
    const configured = renderHook(() => useFloatingChatEmployee('s1'));
    const trigger = screen.getByRole('button', { name: 'floating.quickEmployee' });
    await waitFor(() => expect(trigger).toHaveProperty('disabled', false));
    fireEvent.click(trigger);
    const list = screen.getByRole('listbox', { name: 'floating.quickEmployee', hidden: true });
    expect(within(list).getByText('floating.autoEmployee')).toBeTruthy();
    const search = screen.getByPlaceholderText('picker.search');
    fireEvent.change(search, { target: { value: 'max' } });
    expect(within(list).queryByText('Eve')).toBeNull();
    expect(within(list).getByText('Max').closest('[role=option]')?.querySelector('[data-avatar]')).toBeTruthy();
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(configured.result.current).toBe('e2');
    fireEvent.click(trigger);
    fireEvent.click(within(screen.getByRole('listbox', { name: 'floating.quickEmployee', hidden: true })).getByText('floating.autoEmployee'));
    expect(configured.result.current).toBeNull();
  });
});

describe('floating chat button', () => {
  it('提示区分默认 / 未读 / 运行中', async () => {
    serve();
    renderAt('/team/s1/issues');
    expect(fab()?.getAttribute('aria-label')).toBe('floating.default');
    expect(fab()?.hasAttribute('data-running')).toBe(false);
    cleanup();

    teamQueryClient.clear();
    serve({ '/team/v1/spaces/s1/chats/unread-count': { count: 2, by_chat: { c1: 2 } } });
    renderAt('/team/s1/issues');
    await waitFor(() => expect(fab()?.getAttribute('aria-label')).toBe('floating.unread'));
    expect(fab()?.querySelector('[class*="card-status-done"]')).toBeTruthy();
    cleanup();

    teamQueryClient.clear();
    serve({
      '/team/v1/spaces/s1/chats/unread-count': { count: 2, by_chat: { c1: 2 } },
      '/team/v1/spaces/s1/chats/pending': [{ run_id: 'r1', status: 'running', chat_id: 'c1' }],
    });
    renderAt('/team/s1/issues');
    await waitFor(() => expect(fab()?.getAttribute('aria-label')).toBe('floating.running'));
    expect(fab()?.hasAttribute('data-running')).toBe(true);
    // 运行中是浮钮右上角一颗呼吸的点，整颗浮钮不闪
    expect(fab()?.className).not.toContain('animate-pulse');
    expect(fab()?.querySelector('[data-floating-chat-running]')?.className).toContain('animate-pulse');
  });
});

describe('Team quick chat bar', () => {
  it('shows an awaiting dot for a pending interaction and a red dot for a failed reply', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [
        chat('waiting'),
        chat('failed', {
          has_unread: true,
          last_message: { role: 'assistant', content: '', failure_reason: 'timeout', created_at: '2026-10-01T00:00:00Z' },
        }),
      ],
      '/team/v1/spaces/s1/chats/pending': [{ run_id: 'r1', status: 'running', chat_id: 'waiting', awaiting: true }],
    });
    render(<TeamQuickChatActions spaceId="s1" visited={[]} onForget={() => {}} />);
    const waiting = await screen.findByRole('button', { name: 'Chat waiting' });
    const failed = await screen.findByRole('button', { name: 'Chat failed' });
    expect(waiting.querySelector('[class*="card-status-awaiting"]')).toBeTruthy();
    expect(waiting.querySelector('[class*="animate-spinner"]')).toBeNull();
    expect(failed.querySelector('[class*="card-status-error"]')).toBeTruthy();
  });
});

describe('floating chat panel', () => {
  it('点浮钮弹出面板（浮钮收起），Esc 关闭；不带任务引用', async () => {
    serve();
    renderAt('/team/s1/issues');
    fireEvent.click(fab()!);
    expect(fab()).toBeNull();
    expect(panel()?.getAttribute('data-floating-chat')).toBe('panel');
    expect((panel() as HTMLElement).style.width).toBe('380px');
    const input = await screen.findByRole('textbox', { name: 'input.label' });
    expect(document.querySelector('[data-chat-issue-ref]')).toBeNull();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(panel()).toBeNull();
    expect(fab()).toBeTruthy();
  });

  it('拖左边改宽度并记在本机，展开撑到内容区 90%、再点还原到最小，最小化收回浮钮', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(2000);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(1000);
    serve();
    const view = renderAt('/team/s1/issues');
    fireEvent.click(fab()!);
    await screen.findByRole('textbox', { name: 'input.label' });
    const box = () => panel() as HTMLElement;
    expect([box().style.width, box().style.height]).toEqual(['380px', '600px']);
    // 左边往左拖 100：宽 480，高不变
    fireEvent.pointerDown(document.querySelector('[data-floating-chat-resize="left"]')!, { clientX: 1000, clientY: 500 });
    fireEvent.pointerMove(document, { clientX: 900, clientY: 400 });
    fireEvent.pointerUp(document);
    expect([box().style.width, box().style.height]).toEqual(['480px', '600px']);
    expect(JSON.parse(localStorage.getItem('kwork.team.floatingChat.size')!)).toEqual({ width: 480, height: 600 });
    // 拖不到最小以下
    fireEvent.pointerDown(document.querySelector('[data-floating-chat-resize="corner"]')!, { clientX: 1000, clientY: 500 });
    fireEvent.pointerMove(document, { clientX: 1500, clientY: 900 });
    fireEvent.pointerUp(document);
    expect([box().style.width, box().style.height]).toEqual(['360px', '480px']);
    fireEvent.click(screen.getByRole('button', { name: 'floating.expand' }));
    expect([box().style.width, box().style.height]).toEqual(['1800px', '900px']);
    fireEvent.click(screen.getByRole('button', { name: 'floating.restore' }));
    expect([box().style.width, box().style.height]).toEqual(['360px', '480px']);
    // 重开桌面还是拖过的大小
    fireEvent.pointerDown(document.querySelector('[data-floating-chat-resize="top"]')!, { clientX: 1000, clientY: 500 });
    fireEvent.pointerMove(document, { clientX: 800, clientY: 400 });
    fireEvent.pointerUp(document);
    expect([box().style.width, box().style.height]).toEqual(['360px', '580px']);
    fireEvent.click(screen.getByRole('button', { name: 'dock.minimize' }));
    expect(panel()).toBeNull();
    view.unmount();
    resetFloatingChatForTest();
    renderAt('/team/s1/issues');
    fireEvent.click(fab()!);
    await screen.findByRole('textbox', { name: 'input.label' });
    expect([box().style.width, box().style.height]).toEqual(['360px', '580px']);
    vi.restoreAllMocks();
  });

  it('有弹层开着时 Esc 留给弹层，不关面板', async () => {
    serve();
    renderAt('/team/s1/issues');
    fireEvent.click(fab()!);
    const input = await screen.findByRole('textbox', { name: 'input.label' });
    const menu = document.body.appendChild(document.createElement('div'));
    menu.setAttribute('role', 'menu');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(panel()).toBeTruthy();
    menu.remove();
  });

  it('窄窗口改成贴右侧的全高抽屉', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
    serve();
    renderAt('/team/s1/issues');
    fireEvent.click(fab()!);
    await screen.findByRole('textbox', { name: 'input.label' });
    expect(panel()?.getAttribute('data-floating-chat')).toBe('drawer');
    expect(panel()?.className).toContain('inset-y-0');
    expect(panel()?.className).toContain('right-0');
    // 抽屉不能调大小、没有展开
    expect(document.querySelector('[data-floating-chat-resize]')).toBeNull();
    expect(screen.queryByRole('button', { name: 'floating.expand' })).toBeNull();
    expect(screen.getByRole('button', { name: 'dock.minimize' })).toBeTruthy();
  });

  it('接着上次在浮动面板里用的那段对话，没有就是新对话；新对话回到「新对话」后下次也是新对话', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1'), chat('c2')],
      '/team/v1/chats/c2/messages?limit=50': { messages: [], has_more: false, next_cursor: null },
      '/team/v1/chats/c2/pending': { run_id: null, status: null, queued: [] },
    });
    localStorage.setItem(LAST_CHAT, 'c2');
    renderAt('/team/s1/issues');
    fireEvent.click(fab()!);
    await waitFor(() => expect(document.querySelector('header [data-chat-title]')?.textContent).toBe('Chat c2'));
    // 点「新对话」：记忆清掉
    fireEvent.click(screen.getByRole('button', { name: 'dock.new' }));
    await waitFor(() => expect(document.querySelector('header [data-chat-title]')?.textContent).toBe('window.newChat'));
    expect(localStorage.getItem(LAST_CHAT)).toBeNull();
  });

  it('「在对话页打开」先收起面板：离开对话页后只剩浮钮，面板不会自己弹出', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c2')],
      '/team/v1/chats/c2/messages?limit=50': { messages: [], has_more: false, next_cursor: null },
      '/team/v1/chats/c2/pending': { run_id: null, status: null, queued: [] },
    });
    localStorage.setItem(LAST_CHAT, 'c2');
    renderAt('/team/s1/issues');
    fireEvent.click(fab()!);
    await waitFor(() => expect(document.querySelector('header [data-chat-title]')?.textContent).toBe('Chat c2'));
    fireEvent.click(screen.getByRole('button', { name: 'dock.expand' }));
    // 进了「对话」页（浮动对话整个不出）；面板的开着状态已经清掉
    await waitFor(() => expect(document.querySelector('[data-floating-chat]')).toBeNull());
    expect(renderHook(() => useFloatingChatState()).result.current.open).toBe(false);
  });

  it('记着的对话已经不在（删了 / 归档了）就开新对话', async () => {
    serve({ '/team/v1/spaces/s1/chats?status=active': [chat('c1', { status: 'archived' })] });
    localStorage.setItem(LAST_CHAT, 'c1');
    renderAt('/team/s1/issues');
    fireEvent.click(fab()!);
    await waitFor(() => expect(document.querySelector('header [data-chat-title]')?.textContent).toBe('window.newChat'));
  });

  it('新对话默认员工是上次发消息用的那位，并按空间分开记忆', async () => {
    serve();
    localStorage.setItem(LAST_EMPLOYEE, 'e2');
    renderAt('/team/s1/issues');
    fireEvent.click(fab()!);
    await screen.findByRole('textbox', { name: 'input.label' });
    expect(document.querySelector('[data-chat-identity]')?.textContent).toBe('Max');
  });

  it('the new chat chord opens the configured employee and focuses the input', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('existing')],
      '/team/v1/chats/existing/messages?limit=50': { messages: [], has_more: false, next_cursor: null },
      '/team/v1/chats/existing/pending': { run_id: null, status: null, queued: [] },
    });
    localStorage.setItem(LAST_CHAT, 'existing');
    localStorage.setItem(LAST_EMPLOYEE, 'e1');
    setFloatingChatEmployee('s1', 'e2');
    renderAt('/team/s1/issues');
    fireEvent.click(fab()!);
    await waitFor(() => expect(document.querySelector('[data-chat-title]')?.textContent).toBe('Chat existing'));

    const mac = getAppShortcutPlatform() === 'darwin';
    const chord = { key: 'J', code: 'KeyJ', shiftKey: true, ctrlKey: !mac, metaKey: mac };
    fireEvent.keyDown(window, chord);
    await waitFor(() => expect(document.querySelector('[data-chat-title]')?.textContent).toBe('window.newChat'));
    const textbox = await screen.findByRole('textbox', { name: 'input.label' });
    expect(document.querySelector('[data-chat-identity]')?.textContent).toBe('Max');
    await waitFor(() => expect(document.activeElement).toBe(textbox));
    fireEvent.keyDown(window, chord);
    await waitFor(() => expect(fab()).toBeTruthy());
  });

  const twoChats = () => {
    api.post.mockResolvedValue({}); // 打开有未读的对话会标已读
    serve({
      '/team/v1/spaces/s1/chats?status=active': [
        chat('c1', { updated_at: '2026-10-03T00:00:00Z', has_unread: true }),
        chat('c2', { updated_at: '2026-10-02T00:00:00Z' }),
        chat('c3', { status: 'archived' }),
      ],
      '/team/v1/spaces/s1/chats/pending': [{ run_id: 'r1', status: 'running', chat_id: 'c1' }],
      '/team/v1/chats/c1/messages?limit=50': { messages: [], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
      '/team/v1/chats/c2/messages?limit=50': { messages: [], has_more: false, next_cursor: null },
      '/team/v1/chats/c2/pending': { run_id: null, status: null, queued: [] },
    });
  };
  const title = () => document.querySelector('header [data-chat-title]')?.textContent;

  it('opens an existing chat from the recent menu and switches to a new chat from the same page', async () => {
    twoChats();
    render(
      <Tooltip.Provider>
        <MemoryRouter initialEntries={['/team/s1/issues']}>
          <SpaceCatalogProvider>
            <TeamQuickChatActions spaceId="s1" visited={[]} onForget={() => {}} />
            <FloatingChat showFab={false} />
          </SpaceCatalogProvider>
        </MemoryRouter>
      </Tooltip.Provider>,
    );
    expect(screen.queryByRole('button', { name: 'quickChat.recent' })).toBeNull();
    await waitFor(() => expect(teamQueryClient.getQueryData(chatListOptions('s1').queryKey)).toHaveLength(3));
    fireEvent.click(screen.getByRole('button', { name: 'quickChat.ask' }));
    fireEvent.click(await screen.findByRole('button', { name: 'dock.history' }));
    fireEvent.click(document.querySelector('[data-chat-history-row="c2"]')!);
    await waitFor(() => expect(title()).toBe('Chat c2'));
    expect(fab()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'quickChat.ask' }));
    await waitFor(() => expect(title()).toBe('window.newChat'));
  });

  it('头部「标题 ▾」列出历史对话（不含归档），汇总别的对话在跑 / 未读，选一段就切过去并记住', async () => {
    twoChats();
    localStorage.setItem(LAST_CHAT, 'c2');
    renderAt('/team/s1/issues');
    fireEvent.click(fab()!);
    await waitFor(() => expect(title()).toBe('Chat c2'));
    await waitFor(() => expect(document.querySelector('[data-chat-history-others-running]')?.getAttribute('data-chat-history-others-running')).toBe('1'));
    expect(document.querySelector('[data-chat-history-others-running] .shimmer-text')).toBeTruthy();
    expect(document.querySelector('[data-chat-history-others-unread]')?.textContent).toBe('1');
    fireEvent.click(screen.getByRole('button', { name: 'dock.history' }));
    const rows = [...document.querySelectorAll('[data-chat-history-row]')].map((r) => r.getAttribute('data-chat-history-row'));
    expect(rows).toEqual(['c1', 'c2']);
    const runningRow = document.querySelector('[data-chat-history-row="c1"]');
    expect(runningRow?.querySelector('[data-chat-typing]')?.className).toContain('animate-spinner');
    expect(runningRow?.querySelector('[data-chat-history-unread] [class*="card-status-done"]')).toBeTruthy();
    expect(document.querySelector('[data-chat-history-row="c2"]')?.getAttribute('aria-current')).toBe('true');
    fireEvent.click(document.querySelector('[data-chat-history-row="c1"]')!);
    await waitFor(() => expect(title()).toBe('Chat c1'));
    expect(document.querySelector('[data-chat-history-list]')).toBeNull();
    expect(localStorage.getItem(LAST_CHAT)).toBe('c1');
  });

  it('发送还没返回时切到另一段对话：返回后面板不会被拉回旧对话', async () => {
    window.electronAPI = { ...window.electronAPI, onSelectionContextMenuAddToChat: vi.fn(() => () => {}) } as never;
    twoChats();
    localStorage.setItem(LAST_CHAT, 'c2');
    renderAt('/team/s1/issues');
    fireEvent.click(fab()!);
    await waitFor(() => expect(title()).toBe('Chat c2'));
    let answer!: (v: unknown) => void;
    api.post.mockImplementation((path: string) =>
      path === '/team/v1/chats/c2/messages' ? new Promise((r) => (answer = r)) : Promise.resolve({}));
    const input = (await screen.findByRole('textbox', { name: 'input.label' })) as HTMLElement & {
      editor: { commands: { insertContent: (t: string) => void } };
    };
    await waitFor(() => expect(input.editor).toBeTruthy());
    act(() => input.editor.commands.insertContent('still sending'));
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/chats/c2/messages', expect.anything()));
    fireEvent.click(screen.getByRole('button', { name: 'dock.history' }));
    fireEvent.click(document.querySelector('[data-chat-history-row="c1"]')!);
    await waitFor(() => expect(title()).toBe('Chat c1'));
    await act(async () => answer({ message: { id: 'm1', chat_id: 'c2', role: 'user', content: 'still sending', run_id: 'r9',
      created_at: '2026-10-04T00:00:00Z', attachments: [] }, run_id: 'r9', queued: false }));
    await new Promise((r) => setTimeout(r, 50));
    expect(title()).toBe('Chat c1');
  });

  it('历史下拉分「置顶」「最近」两组', async () => {
    api.post.mockResolvedValue({});
    serve({
      '/team/v1/spaces/s1/chats?status=active': [
        chat('c1', { updated_at: '2026-10-03T00:00:00Z' }),
        chat('c2', { updated_at: '2026-10-02T00:00:00Z', pinned: true, pinned_at: '2026-10-01T00:00:00Z' }),
      ],
      '/team/v1/spaces/s1/chats/pending': [],
      '/team/v1/chats/c1/messages?limit=50': { messages: [], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    localStorage.setItem(LAST_CHAT, 'c1');
    renderAt('/team/s1/issues');
    fireEvent.click(fab()!);
    await waitFor(() => expect(title()).toBe('Chat c1'));
    fireEvent.click(screen.getByRole('button', { name: 'dock.history' }));
    const list = document.querySelector('[data-chat-history-list]')!;
    expect([...list.children].map((el) => el.getAttribute('data-chat-history-row') ?? el.textContent)).toEqual([
      'list.pinnedGroup',
      'c2',
      'list.recent',
      'c1',
    ]);
    expect(document.querySelector('[data-chat-history-row="c1"]')?.getAttribute('aria-current')).toBe('true');
  });

  it('历史里归档正在看的对话：切到相邻的那段', async () => {
    twoChats();
    api.patch.mockImplementation(async () => chat('c2', { status: 'archived' }));
    localStorage.setItem(LAST_CHAT, 'c2');
    renderAt('/team/s1/issues');
    fireEvent.click(fab()!);
    await waitFor(() => expect(title()).toBe('Chat c2'));
    fireEvent.click(screen.getByRole('button', { name: 'dock.history' }));
    fireEvent.click(document.querySelector('[data-chat-history-row="c2"] [data-chat-history-archive]')!);
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/chats/c2/archive', { archived: true }));
    await waitFor(() => expect(title()).toBe('Chat c1'));
  });

  it('已有对话里换员工 = 开这个员工的新对话', async () => {
    twoChats();
    localStorage.setItem(LAST_CHAT, 'c2');
    renderAt('/team/s1/issues');
    fireEvent.click(fab()!);
    await waitFor(() => expect(title()).toBe('Chat c2'));
    const textbox = await screen.findByRole('textbox', { name: 'input.label' });
    await waitFor(() => expect(document.activeElement).toBe(textbox));
    fireEvent.click(screen.getByRole('button', { name: 'input.switchEmployee' }));
    const picker = await screen.findByRole('listbox', { name: 'input.switchEmployee' });
    fireEvent.click(within(picker).getByText('Max'));
    await waitFor(() => expect(title()).toBe('window.newChat'));
    expect(document.querySelector('[data-chat-identity]')?.textContent).toBe('Max');
  });
});

describe('Amadeus', () => {
  const bea = { ...emp, id: 'b1', name: 'Amadeus', system_key: 'kwork' };

  it('空间里还没有 Amadeus：浮动面板顶部出「启用」，选引擎启用后切到它开新对话，「启用」条消失', async () => {
    serve();
    api.post.mockImplementation(async () => {
      serve({ '/team/v1/spaces/s1/employees?include_archived=true': [emp, emp2, bea] });
      return { ...bea, created: true };
    });
    renderAt('/team/s1/inbox');
    fireEvent.click(fab()!);
    const enable = await screen.findByRole('button', { name: 'kwork.enable' });
    fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
    fireEvent.click(enable);
    await waitFor(() => expect(document.querySelector('[data-kwork-offer]')).toBeNull());
    expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/employees/kwork', { engine: 'codex', language: 'zh' });
    await waitFor(() =>
      expect(document.querySelector('[data-chat-employee-pill] [data-chat-identity]')?.textContent).toMatch(/^Amadeus/),
    );
  });

  it('已有 Kwork（含已归档）就不出「启用」', async () => {
    serve({ '/team/v1/spaces/s1/employees?include_archived=true': [emp, { ...bea, archived_at: '2026-10-01' }] });
    renderAt('/team/s1/inbox');
    fireEvent.click(fab()!);
    await screen.findByRole('textbox', { name: 'input.label' });
    expect(document.querySelector('[data-kwork-offer]')).toBeNull();
  });

  it('新对话默认员工：上次用过的优先，其次 Kwork，再次第一个能用的', () => {
    const list = [emp, emp2, bea] as never[];
    expect(defaultChatEmployee('s1', list)).toBe('b1');
    localStorage.setItem(LAST_EMPLOYEE, 'e2');
    expect(defaultChatEmployee('s1', list)).toBe('e2');
    expect(defaultChatEmployee('s1', [emp, { ...bea, archived_at: '2026-10-01' }] as never[])).toBe('e1');
  });
});

describe('defaultChatEmployee', () => {
  const list = [emp, { ...emp2 }] as never[];
  it('上次用过且还能用的优先，否则第一个能用的，一个都没有是 null', () => {
    expect(defaultChatEmployee('s1', list)).toBe('e1');
    localStorage.setItem(LAST_EMPLOYEE, 'e2');
    expect(defaultChatEmployee('s1', list)).toBe('e2');
    expect(defaultChatEmployee('s2', list)).toBe('e1'); // 别的空间的记忆不串
    expect(defaultChatEmployee('s1', [emp, { ...emp2, archived_at: '2026-10-01' }] as never[])).toBe('e1');
    expect(defaultChatEmployee('s1', [{ ...emp, can_invoke: false }] as never[])).toBeNull();
  });
});

// 冷开（参考 Multica #9737）：列表和员工没回来时，头部和关闭钮先出来，消息区是骨架
describe('floating chat cold open', () => {
  it('浮钮出来就预取对话列表和员工，点开时已经在缓存里', async () => {
    serve();
    renderAt('/team/s1/issues');
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/team/v1/spaces/s1/chats?status=active'));
    expect(api.get).toHaveBeenCalledWith('/team/v1/spaces/s1/employees?include_archived=true');
  });

  it('列表还没回来：头部和关闭钮立刻可见、消息区是骨架；回来后换成真的对话', async () => {
    serve();
    const base = api.get.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    api.get.mockImplementation(async (path: string) => {
      if (path.endsWith('/employees?include_archived=true') || path.endsWith('/chats?status=active')) await gate;
      return base(path);
    });
    renderAt('/team/s1/issues');
    act(() => setFloatingChatOpen(true));
    const shell = panel() as HTMLElement;
    expect(within(shell).getByRole('button', { name: 'dock.minimize' })).toBeTruthy();
    expect(shell.querySelector('[data-chat-skeleton]')).not.toBeNull();
    await act(async () => release());
    await waitFor(() => expect(shell.querySelector('[data-chat-skeleton]')).toBeNull());
  });
});

// 浮动对话的发送链路（对应桌面 D-1921）：新对话发出去不绑任务，最小化再开还是那条消息，「在对话页打开」离开浮钮
describe('floating chat send and open-in-chat-page', () => {
  it('浮动面板发的第一条：建的对话不带 issue_id，最小化再开仍在历史里，「在对话页打开」进对话页后不再有浮钮', async () => {
    window.electronAPI = { ...window.electronAPI, platform: 'win32', onSelectionContextMenuAddToChat: vi.fn(() => () => {}) } as never;
    const created = chat('c9', { employee_id: 'e1', employee_name: 'Eve', updated_at: '2026-10-05T00:00:00Z' });
    let chats: TeamChat[] = [];
    const sent: unknown[] = [];
    serve();
    const base = api.get.getMockImplementation()!;
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s1/chats?status=active') return chats;
      if (path === '/team/v1/chats/c9/messages?limit=50') return { messages: sent, has_more: false, next_cursor: null };
      if (path === '/team/v1/chats/c9/pending') return { run_id: null, status: null, queued: [] };
      return base(path);
    });
    api.post.mockImplementation(async (path: string, body?: Record<string, unknown>) => {
      if (path === '/team/v1/spaces/s1/chats') {
        chats = [created];
        return created;
      }
      if (path === '/team/v1/chats/c9/messages') {
        const msg = { id: 'm1', chat_id: 'c9', role: 'user', content: body?.content, run_id: null, failure_reason: null, elapsed_ms: null, created_at: '2026-10-05T00:00:00Z', attachments: [], predicted_prompts: [] };
        sent.push(msg);
        return { message: msg, run_id: 'r9', queued: false };
      }
      return {};
    });

    let where = '';
    function Where() {
      const loc = useLocation();
      where = loc.pathname;
      return null;
    }
    render(
      <MemoryRouter initialEntries={['/team/s1/issues']}>
        <Routes>
          <Route
            path="/team/:spaceId/*"
            element={
              <Tooltip.Provider>
                <SpaceCatalogProvider>
                  <FloatingChat />
                  <Where />
                </SpaceCatalogProvider>
              </Tooltip.Provider>
            }
          />
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.click(fab()!);
    const input = await screen.findByRole('textbox', { name: 'input.label' });
    fireEvent.paste(input, { clipboardData: { files: [], getData: () => 'acc-浮动对话' } });
    await waitFor(() => expect((screen.getByRole('button', { name: 'input.send' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'input.send' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/chats/c9/messages', expect.objectContaining({ content: 'acc-浮动对话' })));
    const createCall = api.post.mock.calls.find(([p]) => p === '/team/v1/spaces/s1/chats');
    expect(createCall?.[1]).not.toHaveProperty('issue_id');
    expect(createCall?.[1]?.employee_id).toBe('e1');
    await waitFor(() => expect(document.querySelector('[data-role="user"]')?.textContent).toContain('acc-浮动对话'));

    // 最小化收回浮钮，再点开还是那条消息
    fireEvent.click(screen.getByRole('button', { name: 'dock.minimize' }));
    expect(panel()).toBeNull();
    fireEvent.click(fab()!);
    await waitFor(() => expect(document.querySelector('[data-role="user"]')?.textContent).toContain('acc-浮动对话'));

    // 在对话页打开：路由进对话页，浮钮和面板都不再渲染
    fireEvent.click(screen.getByRole('button', { name: 'dock.expand' }));
    await waitFor(() => expect(where).toBe('/team/s1/chat'));
    expect(fab()).toBeNull();
    expect(panel()).toBeNull();
  });
});
