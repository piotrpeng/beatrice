// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useParams } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../query/client';
const { get, post, put, del, sortable, auth, notice } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  del: vi.fn(async () => ({})),
  put: vi.fn(async () => []),
  /** 侧栏置顶区的 SortableList：拖拽在 jsdom 里模拟不了，记下 onReorder 直接调（真组件另有 SortableList.test） */
  sortable: { onReorder: null as null | ((ids: string[]) => void) },
  auth: { dataOwnerId: 'u1', user: null as { name: string; avatar: string | null } | null },
  /** 更新公告状态（MainLayout 与 TeamLayout 各挂一份，这里只看 TeamLayout 接没接上） */
  notice: {
    open: false,
    mode: 'list',
    releaseNotes: null as null | { version: string },
    allVersions: [] as string[],
    loadVersion: vi.fn(),
    dismiss: vi.fn(),
    onOpen: vi.fn(),
    onOpenVersion: vi.fn(),
  },
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('@/components/title-bar/MenuButton', () => ({ MenuButton: () => null }));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));
vi.mock('@/components/sidebar/UserInfoSection', () => ({
  UserInfoSection: ({ onOpenUpdateNotice }: { onOpenUpdateNotice?: () => void }) => (
    <div data-testid="account-bar">
      {onOpenUpdateNotice && <button type="button" aria-label="notice-entry" onClick={onOpenUpdateNotice} />}
    </div>
  ),
}));
vi.mock('@/components/sidebar/UpdateBanner', () => ({ UpdateBanner: () => <div data-testid="update-banner" />, FloatingUpdateBanner: () => null }));
vi.mock('@/components/UpdateNoticeDialog', () => ({
  UpdateNoticeDialog: ({ open }: { open: boolean }) => <div data-testid="update-notice-dialog" data-open={String(open)} />,
}));
vi.mock('@/hooks/useUpdateNotice', () => ({ useUpdateNotice: () => notice }));
vi.mock('@/components/sidebar/SidebarQuotaEntry', () => ({ SidebarQuotaEntry: () => <div data-testid="sidebar-quota-entry" /> }));
vi.mock('../issues/catalog', () => ({
  SpaceCatalogProvider: ({ children }: { children: React.ReactNode }) => children,
  useIssueCatalog: () => ({ me: null }),
}));
vi.mock('../issues/CreateIssueDialog', () => ({
  CreateIssueDialog: ({ open }: { open: boolean }) => (open ? <div role="dialog" aria-label="create-issue" /> : null),
}));
vi.mock('@/hooks/useTheme', () => ({ useTheme: () => ({ theme: 'system', setTheme: () => {} }) }));
vi.mock('../TeamDeepLinkHost', () => ({ TeamDeepLinkHost: () => null }));
vi.mock('../api', async (original) => ({
  ...await original<typeof import('../api')>(), teamApi: { get, post, put, del },
}));
vi.mock('@/components/sidebar/SortableList', () => ({
  SortableList: <T,>({ items, getId, renderItem, onReorder }: {
    items: T[]; getId: (t: T) => string; renderItem: (t: T, i: number) => React.ReactNode; onReorder: (ids: string[]) => void;
  }) => {
    sortable.onReorder = onReorder;
    return <div>{items.map((it, i) => <div key={getId(it)}>{renderItem(it, i)}</div>)}</div>;
  },
}));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));

import { ModeSwitcher } from '../ModeSwitcher';
import { TeamApiError } from '../api';
import { loadMode, loadRoute, saveRoute, teamMode } from '../modeStore';
import { issueDrafts } from '../issues/draftStore';
import { UnreadBadge } from '../NavBits';
import { TeamLayout } from '../TeamLayout';
import { scrollFadeStyle } from '../useScrollFade';
import type { TeamSpacesState } from '../useTeamSpaces';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>;
}

function TeamSwitcher({ state }: { state: TeamSpacesState }) {
  return <ModeSwitcher current={teamMode(useParams().spaceId ?? '')} state={state} />;
}

function respond(routes: Record<string, unknown>) {
  get.mockImplementation(async (path: string) => {
    if (path in routes) {
      const value = routes[path];
      if (value instanceof Error) throw value;
      return value;
    }
    throw new Error(`unexpected ${path}`);
  });
}

function openMenu() {
  const trigger = screen.getByRole('button', { name: 'switcher.label' });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.keyDown(trigger, { key: 'Enter' });
}

const SPACES = [
  { id: 's1', name: 'Chip', slug: 'chip', role: 'owner' as const, issue_prefix: 'CHIP' },
  { id: 's2', name: 'Infra', slug: 'infra', role: 'member' as const, issue_prefix: 'INF' },
];

beforeEach(() => {
  teamQueryClient.clear();
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  localStorage.clear();
  get.mockReset();
  del.mockClear();
  auth.user = null;
  notice.open = false;
  notice.releaseNotes = null;
  notice.onOpen.mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ModeSwitcher', () => {
  const state = (over: Partial<TeamSpacesState> = {}): TeamSpacesState => ({
    spaces: SPACES,
    unread: { s1: 3 },
    loaded: true,
    refresh: () => {},
    ...over,
  });

  it('lists Solo, my team spaces with pending counts, and create', async () => {
    render(
      <MemoryRouter initialEntries={['/cc-agent']}>
        <ModeSwitcher current="solo" state={state()} />
      </MemoryRouter>,
    );
    expect(loadMode('u1')).toBe('solo');
    openMenu();
    const items = await screen.findAllByRole('menuitem');
    expect(items.map((el) => el.textContent)).toEqual([
      'switcher.solo',
      'CChip3',
      'IInfra',
      'switcher.createSpace',
    ]);
  });

  it('Solo is labelled with its own name, not the signed-in user; the current space has only a check, its unread lives on the inbox row', async () => {
    auth.user = { name: 'marcus', avatar: null };
    const { container } = render(
      <MemoryRouter>
        <ModeSwitcher current="team:s1" state={state({ unread: { s1: 3, s2: 2 } })} />
      </MemoryRouter>,
    );
    openMenu();
    const items = await screen.findAllByRole('menuitem');
    expect(items.map((el) => el.textContent)).toEqual(['Mswitcher.solo', 'CChip', 'IInfra2', 'switcher.createSpace']);
    expect(items[1].querySelector('svg')).not.toBeNull();
    cleanup();
    render(
      <MemoryRouter>
        <ModeSwitcher current="solo" state={state()} />
      </MemoryRouter>,
    );
    expect(container.ownerDocument.querySelector('button[aria-label="switcher.label"]')!.textContent).toBe('Mswitcher.solo3');
  });

  it('shows only Solo and create when the space list is unavailable', async () => {
    render(
      <MemoryRouter>
        <ModeSwitcher current="solo" state={state({ spaces: [], unread: {}, loaded: false })} />
      </MemoryRouter>,
    );
    openMenu();
    const items = await screen.findAllByRole('menuitem');
    expect(items.map((el) => el.textContent)).toEqual(['switcher.solo', 'switcher.createSpace']);
  });

  it('switching to a space remembers the mode and opens its inbox', async () => {
    render(
      <MemoryRouter initialEntries={['/cc-agent']}>
        <ModeSwitcher current="solo" state={state()} />
        <Where />
      </MemoryRouter>,
    );
    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: /Infra/ }));
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/team/s2/inbox'));
    expect(loadMode('u1')).toBe('team:s2');
  });

  it('switching between spaces keeps the page type; a detail page lands on its list', async () => {
    render(
      <MemoryRouter initialEntries={['/team/s1/issues/i9']}>
        <ModeSwitcher current="team:s1" state={state()} />
        <Where />
      </MemoryRouter>,
    );
    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: /Infra/ }));
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/team/s2/issues'));
  });

  it('switching back restores where I was in each mode, and falls back when the remembered page is gone', async () => {
    saveRoute('u1', teamMode('s2'), '/team/s2/issues/i7');
    render(
      <MemoryRouter initialEntries={['/cc-agent/sess-1?x=1']}>
        <Routes>
          <Route
            path="/team/:spaceId/*"
            element={<><TeamSwitcher state={state()} /><Where /></>}
          />
          <Route path="*" element={<><ModeSwitcher current="solo" state={state()} /><Where /></>} />
        </Routes>
      </MemoryRouter>,
    );
    const where = () => screen.getByTestId('where').textContent;
    respond({ '/team/v1/issues/i7': { id: 'i7' } });
    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: /Infra/ }));
    await waitFor(() => expect(where()).toBe('/team/s2/issues/i7'));

    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'switcher.solo' }));
    await waitFor(() => expect(where()).toBe('/cc-agent/sess-1'));

    respond({ '/team/v1/issues/i7': new TeamApiError('not found', 'team_issue_not_found', 404) });
    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: /Infra/ }));
    await waitFor(() => expect(where()).toBe('/team/s2/inbox'));
  });

  it('the button counts unread in other spaces (11), with a tooltip line per space', async () => {
    const { container, rerender } = render(
      <MemoryRouter>
        <ModeSwitcher current="team:s1" state={state()} />
      </MemoryRouter>,
    );
    const trigger = () => container.querySelector('button[aria-label="switcher.label"]')!;
    expect(trigger().textContent).toBe('CChip');
    rerender(
      <MemoryRouter>
        <ModeSwitcher current="solo" state={state({ unread: { s1: 3, s2: 8 } })} />
      </MemoryRouter>,
    );
    expect(trigger().textContent).toBe('switcher.solo11');
    // 键盘焦点才弹提示（指针交互后的焦点不弹，见 Tip）。
    fireEvent.keyDown(document, { key: 'Tab' });
    fireEvent.focus(trigger());
    expect((await screen.findByRole('tooltip')).textContent).toBe('switcher.unreadInSpace\nswitcher.unreadInSpace');
  });

  it('a space with unread opens its inbox instead of the remembered page', async () => {
    saveRoute('u1', teamMode('s1'), '/team/s1/projects');
    saveRoute('u1', teamMode('s2'), '/team/s2/projects');
    render(
      <MemoryRouter initialEntries={['/cc-agent']}>
        <ModeSwitcher current="solo" state={state()} />
        <Where />
      </MemoryRouter>,
    );
    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: /Chip/ }));
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/team/s1/inbox'));
    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: /Infra/ }));
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/team/s2/projects'));
  });

  it('compact shows only the avatar and puts the name in the tooltip', async () => {
    const { container } = render(
      <MemoryRouter>
        <ModeSwitcher compact current="team:s2" state={state()} />
      </MemoryRouter>,
    );
    const trigger = container.querySelector('button[aria-label="switcher.label"]')!;
    expect(trigger.textContent).toBe('I3');
    fireEvent.keyDown(document, { key: 'Tab' });
    fireEvent.focus(trigger);
    expect((await screen.findByRole('tooltip')).textContent).toBe('Infra\nswitcher.unreadInSpace');
  });
});

describe('UnreadBadge', () => {
  it('hides zero, caps at 99+, and inverts on the selected row', () => {
    const { container, rerender } = render(<UnreadBadge count={0} />);
    expect(container.textContent).toBe('');
    rerender(<UnreadBadge count={120} />);
    expect(container.textContent).toBe('99+');
    rerender(<UnreadBadge count={12} max={9} />);
    expect(container.textContent).toBe('9+');
    expect(container.firstElementChild?.className).toContain('accent-cta-bg-pure');
    rerender(<UnreadBadge count={3} inverted />);
    expect(container.firstElementChild?.className).toContain('bg-[var(--sidebar-item-active-foreground)]');
  });
});

describe('TeamLayout', () => {
  function renderAt(path: string) {
    return render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/team/:spaceId" element={<TeamLayout />}>
            <Route path="*" element={<Where />} />
          </Route>
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    );
  }

  it('shows saved issue views only when pinned and opens the pinned view', async () => {
    respond({
      '/team/v1/spaces': SPACES,
      '/team/v1/spaces/s1/issue-views': [
        { id: 'qa', name: 'Waiting for QA', shared: true, config: { scope: 'issues' } },
        { id: 'review', name: 'Waiting for review', shared: true, config: { scope: 'issues' } },
      ],
      '/team/v1/spaces/s1/pins': [
        { id: 'p1', item_type: 'view', item_id: 'qa', title: 'Waiting for QA' },
      ],
    });
    renderAt('/team/s1/issues');
    const link = await screen.findByRole('link', { name: 'Waiting for QA' });
    expect(link.getAttribute('href')).toBe('/team/s1/issues?view=qa');
    expect(screen.queryByRole('link', { name: 'Waiting for review' })).toBeNull();
    fireEvent.click(link);
    await waitFor(() => expect(link.getAttribute('aria-current')).toBe('page'));
  });

  it('renders the team navigation in its fixed order', async () => {
    respond({
      '/team/v1/spaces': SPACES,
      '/team/v1/inbox/unread-summary': { s1: 2 },
      '/team/v1/spaces/s1/pins': [{ id: 'p1', item_type: 'issue', item_id: 'i9', title: 'Tape-out' }],
    });
    renderAt('/team/s1/issues');
    const nav = screen.getByRole('complementary', { name: 'nav.ariaLabel' });
    await screen.findByText('Tape-out');
    const rows = Array.from(nav.querySelectorAll('a'));
    for (const row of rows) expect(row.classList.contains('flex')).toBe(true);
    const links = rows.map((a) => [a.textContent, a.getAttribute('href')]);
    expect(links).toEqual([
      ['nav.inbox2', '/team/s1/inbox'],
      ['nav.myIssues', '/team/s1/my-issues'],
      ['nav.chat', '/team/s1/chat'],
      ['Tape-out', '/team/s1/issues/i9'],
      ['nav.goals', '/team/s1/goals'],
      ['nav.issues', '/team/s1/issues'],
      ['nav.projects', '/team/s1/projects'],
      ['nav.autopilots', '/team/s1/autopilots'],
      ['nav.employees', '/team/s1/employees'],
      ['nav.squads', '/team/s1/squads'],
      ['nav.skills', '/team/s1/skills'],
      ['nav.usage', '/team/s1/usage'],
    ]);
    for (const label of ['nav.groups.pinned', 'nav.groups.work', 'nav.groups.aiTeam']) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    expect(screen.queryByText('folder.projects')).toBeNull();
    const activeRow = nav.querySelector('a[aria-current="page"]');
    expect(activeRow?.getAttribute('href')).toBe('/team/s1/issues');
    expect(activeRow?.classList.contains('bg-sidebar-item-active')).toBe(true);
    expect(loadMode('u1')).toBe('team:s1');
  });

  it('reorders pins by dragging: shows the new order at once and saves positions 1..n (Multica useReorderPins)', async () => {
    respond({
      '/team/v1/spaces': SPACES,
      '/team/v1/inbox/unread-summary': {},
      '/team/v1/spaces/s1/pins': [
        { id: 'p1', item_type: 'issue', item_id: 'i9', title: 'Tape-out' },
        { id: 'p2', item_type: 'project', item_id: 'pj', title: 'Wafer' },
      ],
    });
    renderAt('/team/s1/issues');
    await screen.findByText('Wafer');
    const pinned = () => Array.from(document.querySelectorAll('a')).map((a) => a.textContent).filter((t) => t === 'Tape-out' || t === 'Wafer');
    expect(pinned()).toEqual(['Tape-out', 'Wafer']);
    // 置顶行是链接：不走浏览器自带的链接拖拽
    expect(screen.getByText('Wafer').closest('a')?.getAttribute('draggable')).toBe('false');
    act(() => sortable.onReorder!(['p2', 'p1']));
    await waitFor(() => expect(pinned()).toEqual(['Wafer', 'Tape-out']));
    expect(put).toHaveBeenCalledWith('/team/v1/spaces/s1/pins/reorder', { items: [{ id: 'p2', position: 1 }, { id: 'p1', position: 2 }] });
  });

  it('draws pins by type, shows the first 5 with a fold, and unpins from the row (Multica PinRow)', async () => {
    const pin = (n: number, extra: Record<string, unknown> = {}) => ({ id: `p${n}`, item_type: 'issue', item_id: `i${n}`, title: `Pin ${n}`, ...extra });
    respond({
      '/team/v1/spaces': SPACES,
      '/team/v1/inbox/unread-summary': {},
      '/team/v1/spaces/s1/pins': [
        pin(1, { status: 'done', status_category: 'done', status_color: '#3b82f6' }),
        pin(2, { item_type: 'project', item_id: 'pj', icon: '🚀' }),
        pin(3, { item_type: 'view', item_id: 'v1' }),
        pin(4),
        pin(5),
        pin(6),
      ],
    });
    renderAt('/team/s1/issues');
    await screen.findByText('Pin 5');
    const titles = () => Array.from(document.querySelectorAll('a')).map((a) => a.textContent?.replace('🚀', '')).filter((t) => t?.startsWith('Pin '));
    expect(titles()).toEqual(['Pin 1', 'Pin 2', 'Pin 3', 'Pin 4', 'Pin 5']);
    // 图标按类型：任务 = 状态圈（done 是实心勾）、项目 = 项目 emoji、视图 = 图层，不再是同一个图钉
    const row = (name: string) => screen.getByText(name).closest('a')!;
    // 状态圈是行左边盖在链接上的按钮（点它改状态），和链接同在一个行容器里
    expect(row('Pin 1').parentElement!.querySelector('svg circle[fill="#3b82f6"]')).not.toBeNull();
    expect(row('Pin 2').textContent).toContain('🚀');
    expect(row('Pin 3').querySelector('svg.lucide-layers')).not.toBeNull();
    const more = screen.getByRole('button', { name: 'nav.showMorePins' });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(more);
    expect(titles()).toHaveLength(6);
    fireEvent.click(screen.getByRole('button', { name: 'nav.showFewerPins' }));
    expect(titles()).toHaveLength(5);
    // 拖动只重排前 5 个时，藏起来的第 6 个接在后面，不丢
    act(() => sortable.onReorder!(['p5', 'p4', 'p3', 'p2', 'p1']));
    await waitFor(() => expect(titles()[0]).toBe('Pin 5'));
    expect(put).toHaveBeenCalledWith('/team/v1/spaces/s1/pins/reorder', {
      items: ['p5', 'p4', 'p3', 'p2', 'p1', 'p6'].map((id, i) => ({ id, position: i + 1 })),
    });
    fireEvent.click(screen.getAllByRole('button', { name: 'nav.unpin' })[0]);
    expect(del).toHaveBeenCalledWith('/team/v1/pins/p5');
    await waitFor(() => expect(screen.queryByText('Pin 5')).toBeNull());
  });

  it('puts the unread chat message total on the 对话 row, not counting the chat I am looking at', async () => {
    const routes = {
      '/team/v1/spaces': SPACES,
      '/team/v1/inbox/unread-summary': {},
      '/team/v1/spaces/s1/pins': [],
      '/team/v1/spaces/s1/chats/unread-count': { count: 4, by_chat: { c1: 3, c2: 1 } },
    };
    respond(routes);
    renderAt('/team/s1/issues');
    await screen.findByRole('link', { name: 'nav.chat4' });
    cleanup();
    renderAt('/team/s1/chat?session=c1');
    await screen.findByRole('link', { name: 'nav.chat1' });
    cleanup();
    teamQueryClient.clear(); // 缓存不随卸载丢：这里模拟重新进应用后拉取失败
    respond({ ...routes, '/team/v1/spaces/s1/chats/unread-count': new Error('down') });
    renderAt('/team/s1/issues');
    await screen.findByRole('link', { name: 'nav.chat' });
  });

  it('marks all conversations read from the navigation context menu', async () => {
    const path = '/team/v1/spaces/s1/chats/unread-count';
    const routes = {
      '/team/v1/spaces': SPACES,
      '/team/v1/inbox/unread-summary': {},
      '/team/v1/spaces/s1/pins': [],
      [path]: { count: 2, by_chat: { c1: 2 } },
    };
    respond(routes);
    post.mockImplementationOnce(async () => {
      respond({ ...routes, [path]: { count: 0, by_chat: {} } });
      return { chat_ids: ['c1'], read_at: '2026-11-18T00:00:00Z' };
    });
    renderAt('/team/s1/issues');
    fireEvent.contextMenu(await screen.findByRole('link', { name: 'nav.chat2' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'readAll' }));
    expect(post).toHaveBeenCalledWith('/team/v1/spaces/s1/chats/read-all');
    await screen.findByRole('link', { name: 'nav.chat' });
  });

  it('lights a dot on 新建任务 while there is an unsent draft, and drops it when the draft goes', async () => {
    respond({ '/team/v1/spaces': SPACES, '/team/v1/inbox/unread-summary': {}, '/team/v1/spaces/s1/pins': [] });
    const { container } = renderAt('/team/s1/issues');
    await screen.findByRole('link', { name: 'nav.chat' });
    const dot = () => container.querySelector('[data-draft-dot]');
    expect(dot()).toBeNull();
    // 只改过状态之类、没写字的不算草稿
    await act(async () => issueDrafts.save('s1', { manual: { title: ' ', description: '' } as never }));
    expect(dot()).toBeNull();
    await act(async () => issueDrafts.save('s1', { prompt: '修一下登录' }));
    expect(dot()).not.toBeNull();
    // 别的空间的草稿不亮这个空间
    await act(async () => issueDrafts.delete('s1'));
    expect(dot()).toBeNull();
    await act(async () => issueDrafts.save('s2', { prompt: 'x' }));
    expect(dot()).toBeNull();
    await act(async () => issueDrafts.delete('s2'));
  });

  it('mirrors the unread total of all spaces onto the taskbar badge, only once it is fetched', async () => {
    const setTeamUnread = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('electronAPI', { notificationSetTeamUnread: setTeamUnread });
    respond({ '/team/v1/spaces': SPACES, '/team/v1/inbox/unread-summary': { s1: 2, s2: 5 }, '/team/v1/spaces/s1/pins': [] });
    renderAt('/team/s1/issues');
    await waitFor(() => expect(setTeamUnread).toHaveBeenCalledWith(7));
    expect(setTeamUnread).not.toHaveBeenCalledWith(0); // 挂载时的空初值不清角标
  });

  it('includes unread replies in the macOS badge while keeping the inbox count in the sidebar', async () => {
    const setTeamUnread = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('electronAPI', { platform: 'darwin', notificationSetTeamUnread: setTeamUnread });
    respond({ '/team/v1/spaces': SPACES, '/team/v1/inbox/unread-summary': { s1: 2, s2: 5 },
      '/team/v1/chats/unread-summary': { s1: 3, s2: 1 }, '/team/v1/spaces/s1/pins': [] });
    renderAt('/team/s1/issues');
    await waitFor(() => expect(setTeamUnread).toHaveBeenLastCalledWith(11));
  });
  it('collapses with Ctrl+B, opens new issue with C, and folds groups', async () => {
    respond({ '/team/v1/spaces': SPACES, '/team/v1/inbox/unread-summary': {}, '/team/v1/spaces/s1/pins': [] });
    renderAt('/team/s1/issues');
    const nav = () => screen.queryByRole('complementary', { name: 'nav.ariaLabel' });
    expect(nav()).toBeTruthy();
    expect(nav()!.contains(screen.getByTestId('account-bar'))).toBe(false);

    expect(screen.getAllByRole('button', { name: 'switcher.label' })).toHaveLength(1);
    fireEvent.keyDown(window, { key: 'b', code: 'KeyB', ctrlKey: true });
    expect(nav()).toBeNull();
    // 收起后顶栏留一个只有头像的切换器（侧栏里那个 aria-hidden 了），页面标题行多让出它的宽度
    const compact = screen.getByRole('button', { name: 'switcher.label' });
    await waitFor(() => expect(compact.textContent).toBe('C'));
    expect(document.querySelector('main')!.style.getPropertyValue('--team-chrome-inset')).toBe('100px');
    expect(screen.getByRole('button', { name: 'contentHeader.toggleSidebar' }).getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'contentHeader.toggleSidebar' }));
    expect(nav()).toBeTruthy();

    fireEvent.keyDown(window, { key: 'c', code: 'KeyC' });
    expect(await screen.findByRole('dialog', { name: 'create-issue' })).toBeTruthy();

    const work = screen.getByRole('button', { name: 'nav.groups.work' });
    expect(work.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(work);
    expect(work.getAttribute('aria-expanded')).toBe('false');
    // 当前「任务」页在收起的「工作」里：标题换成选中样式并写出「任务」；「AI 团队」收起时没有
    expect(work.className).toContain('bg-sidebar-item-active');
    expect(work.textContent).toBe('nav.groups.worknav.issues');
    const aiTeam = screen.getByRole('button', { name: 'nav.groups.aiTeam' });
    fireEvent.click(aiTeam);
    expect(aiTeam.className).not.toContain('bg-sidebar-item-active');
    expect(aiTeam.textContent).toBe('nav.groups.aiTeam');
  });

  it('switching to Solo from a space drops the team navigation and lands on the Solo page', async () => {
    respond({ '/team/v1/spaces': SPACES, '/team/v1/inbox/unread-summary': {}, '/team/v1/spaces/s1/pins': [] });
    renderAt('/team/s1/issues');
    expect(screen.getByRole('complementary', { name: 'nav.ariaLabel' })).toBeTruthy();
    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'switcher.solo' }));
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/cc-agent'));
    expect(screen.queryByRole('complementary', { name: 'nav.ariaLabel' })).toBeNull();
  });

  it('collapsed navigation keeps an avatar-only switcher that switches back to Solo', async () => {
    respond({ '/team/v1/spaces': SPACES, '/team/v1/inbox/unread-summary': {}, '/team/v1/spaces/s1/pins': [] });
    renderAt('/team/s1/issues');
    fireEvent.keyDown(window, { key: 'b', code: 'KeyB', ctrlKey: true });
    expect(screen.queryByRole('complementary', { name: 'nav.ariaLabel' })).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: 'switcher.label' }).textContent).toBe('C'));
    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'switcher.solo' }));
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/cc-agent'));
  });

  it('new-issue row in the nav opens the new-issue window', async () => {
    respond({ '/team/v1/spaces': SPACES, '/team/v1/inbox/unread-summary': {}, '/team/v1/spaces/s1/pins': [] });
    renderAt('/team/s1/issues');
    fireEvent.click(await screen.findByRole('button', { name: 'search.commands.newIssue' }));
    expect(await screen.findByRole('dialog', { name: 'create-issue' })).toBeTruthy();
  });

  it('a collapsed 工作 group names the current page, and goes back to its own name when reopened', async () => {
    respond({ '/team/v1/spaces': SPACES, '/team/v1/inbox/unread-summary': {}, '/team/v1/spaces/s1/pins': [] });
    renderAt('/team/s1/issues');
    const work = await screen.findByRole('button', { name: 'nav.groups.work' });
    fireEvent.click(work);
    expect(work.textContent).toBe('nav.groups.worknav.issues');
    fireEvent.click(work);
    expect(work.textContent).toBe('nav.groups.work');
  });

  it('caps the navigation at 240px in a narrow window without touching the saved width', async () => {
    respond({ '/team/v1/spaces': SPACES, '/team/v1/inbox/unread-summary': {}, '/team/v1/spaces/s1/pins': [] });
    localStorage.setItem('sidebar-width', '351');
    const wide = window.matchMedia;
    window.matchMedia = ((query: string) => ({ ...wide(query), matches: query === '(max-width: 1099px)' })) as typeof window.matchMedia;
    try {
      const { container } = renderAt('/team/s1/inbox');
      await act(async () => {});
      expect((container.querySelector('aside') as HTMLElement).style.width).toBe('240px');
      expect(localStorage.getItem('sidebar-width')).toBe('351');
    } finally {
      window.matchMedia = wide;
    }
  });

  it('remembers the page per space so `/` returns to it', async () => {
    respond({ '/team/v1/spaces': SPACES, '/team/v1/inbox/unread-summary': {}, '/team/v1/spaces/s1/pins': [] });
    renderAt('/team/s1/projects?tab=x');
    await act(async () => {});
    expect(loadRoute('u1', teamMode('s1'))).toBe('/team/s1/projects?tab=x');
  });

  it('hides pins on failure and falls back to Solo when I am no longer in the space', async () => {
    respond({
      '/team/v1/spaces': [SPACES[1]],
      '/team/v1/inbox/unread-summary': new Error('down'),
      '/team/v1/spaces/s1/pins': new Error('down'),
    });
    renderAt('/team/s1/inbox');
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/cc-agent'));
  });

  it('opens the first-run guide instead when no space is left and I never went through it', async () => {
    respond({
      '/team/v1/spaces': [],
      '/team/v1/inbox/unread-summary': {},
      '/team/v1/spaces/s1/pins': [],
      '/team/v1/me': { id: 'u1', username: 'u1', display_name: 'u1', onboarded_at: null },
    });
    renderAt('/team/s1/inbox');
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/team-onboarding'));
  });

  it('stays put when the space list cannot be fetched', async () => {
    respond({});
    renderAt('/team/s1/inbox');
    await act(async () => {});
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/inbox');
    expect(screen.queryByText('nav.groups.pinned')).toBeNull();
  });

  it('the account bar opens the update notice, and the update banner sits in the sidebar', async () => {
    respond({ '/team/v1/spaces': SPACES });
    renderAt('/team/s1/inbox');
    await act(async () => {});
    expect(screen.getByTestId('update-banner')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'notice-entry' }));
    expect(notice.onOpen).toHaveBeenCalledTimes(1);
  });

  it('mounts the update notice dialog once release notes are loaded, and shows it when open', async () => {
    respond({ '/team/v1/spaces': SPACES });
    renderAt('/team/s1/inbox');
    await act(async () => {});
    expect(screen.queryByTestId('update-notice-dialog')).toBeNull();
    notice.releaseNotes = { version: '1.6.0' };
    notice.open = true;
    cleanup();
    renderAt('/team/s1/inbox');
    await act(async () => {});
    expect(screen.getByTestId('update-notice-dialog').getAttribute('data-open')).toBe('true');
  });
});

describe('scrollFadeStyle', () => {
  it('fades only the side that can still scroll, and nothing when it does not overflow', () => {
    expect(scrollFadeStyle('none', 24)).toBeUndefined();
    expect(scrollFadeStyle('end', 24)?.maskImage).toBe('linear-gradient(to bottom, black 0%, black calc(100% - 24px), transparent 100%)');
    expect(scrollFadeStyle('start', 24)?.maskImage).toBe('linear-gradient(to bottom, transparent 0%, black 24px, black 100%)');
    expect(scrollFadeStyle('both', 24)?.maskImage).toBe(
      'linear-gradient(to bottom, transparent 0%, black 24px, black calc(100% - 24px), transparent 100%)',
    );
  });
});
