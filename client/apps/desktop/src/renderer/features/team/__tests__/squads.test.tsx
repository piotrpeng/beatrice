// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../query/client';
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() }));
const confirm = vi.hoisted(() => vi.fn(async () => true));
const navigate = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('react-router-dom', async (orig) => ({
  ...(await orig<typeof import('react-router-dom')>()),
  useNavigate: () => navigate,
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'awb:bob' } }) }));
vi.mock('../useTeamMe', () => ({ useTeamMe: () => ({ id: 'u-bob', username: 'bob', display_name: 'bob' }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));
vi.mock('../nav', async (orig) => ({ ...(await orig<typeof import('../nav')>()), useTeamSpaceId: () => 's1' }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));

import { toast } from '@/lib/toast';
import { TeamApiError } from '../api';
import { ActorFace } from '../avatar/ActorAvatar';
import { IssueCatalogProvider, SpaceCatalogProvider } from '../issues/catalog';
import { employeeDictionaryOptions, squadAllListOptions } from '../query/queries';
import { CreateSquadDialog } from '../squads/CreateSquadDialog';
import { SquadDetailPage } from '../pages/SquadDetailPage';
import { SquadsPage } from '../pages/SquadsPage';
import type { SpaceMember } from '../spaces/useSpace';

// 指令框是所见即所得编辑器（Tiptap），jsdom 里没有版面：量位置的接口补空实现
const noRect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects = () => [];
  proto.getBoundingClientRect = () => noRect;
}
type InstructionsEd = HTMLElement & { editor: { commands: { insertContent: (t: string) => void; focus: (at: string) => void }; getText: () => string } };

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const member = (username: string, role: string) => ({
  space_id: 's1', user_id: `u-${username}`, username, display_name: username.toUpperCase(), role, kind: 'human',
  created_at: '2026-10-01T00:00:00Z',
});
const emp = (id: string, name: string, owner: string, canInvoke = true) => ({
  id, name, avatar: '', owner_id: owner, can_invoke: canInvoke, archived_at: null,
});
const squad = (id: string, name: string, creator: string, extra: Record<string, unknown> = {}) => ({
  id, space_id: 's1', name, description: '', instructions: '', avatar: '', leader_id: 'e-lead', leader_name: 'Lead',
  leader_avatar: '', creator_id: creator, creator_name: creator, created_at: '2026-10-01T00:00:00Z',
  updated_at: '2026-10-01T00:00:00Z', archived_at: null, member_count: 1, member_preview: [], ...extra,
});
const sm = (type: string, id: string, name: string, role = '') => ({
  squad_id: 'q1', member_type: type, member_id: id, role, name, avatar: '', created_at: '',
});

function serve(role: string, routes: Record<string, unknown>) {
  api.get.mockImplementation(async (path: string) => {
    if (path === '/team/v1/spaces/s1') return { id: 's1', name: 'Chip', role };
    if (path === '/team/v1/spaces/s1/members') return [member('alice', 'owner'), member('bob', role)];
    if (path in routes) return routes[path];
    throw new Error(`unexpected ${path}`);
  });
}

function openMenu(name: string, scope: Pick<typeof screen, 'getByRole'> = screen) {
  const trigger = scope.getByRole('button', { name });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.keyDown(trigger, { key: 'Enter' });
}

beforeEach(() => {
  teamQueryClient.clear();
  localStorage.clear();
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
  for (const fn of [...Object.values(api), navigate]) fn.mockReset();
  confirm.mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('SquadsPage', () => {
  it('uses current member avatars for the squad and shows fewer faces in an inline avatar', async () => {
    const preview = [sm('employee', 'e-lead', 'Lead', 'leader'), sm('member', 'u-alice', 'Alice'), sm('employee', 'e-w', 'Worker')];
    const row = { ...squad('q1', 'Core', 'u-bob', { member_count: 3 }), member_preview: preview };
    const leader = { ...emp('e-lead', 'Lead', 'u-bob'), avatar: 'preset:steins-gate/kurisu' };
    const worker = { ...emp('e-w', 'Worker', 'u-bob'), avatar: 'preset:steins-gate/mayuri' };
    const employeesPath = '/team/v1/spaces/s1/employees?include_archived=true&include_deleted=true';
    const squadsPath = '/team/v1/spaces/s1/squads?include_archived=true';
    const responses = {
      '/team/v1/spaces/s1/squads': [row],
      [squadsPath]: [row],
      '/team/v1/spaces/s1/employees?include_archived=true': [leader, worker],
      [employeesPath]: [leader, worker],
    };
    serve('owner', responses);
    const { container } = render(
      <MemoryRouter><SpaceCatalogProvider>
        <SquadsPage />
        <span data-testid="inline-squad"><ActorFace type="squad" id="q1" /></span>
      </SpaceCatalogProvider></MemoryRouter>,
    );
    const collage = () => container.querySelector('td [data-avatar-collage]');
    const inline = screen.getByTestId('inline-squad');
    await waitFor(() => expect(collage()?.querySelector('[data-avatar-preset="steins-gate/kurisu"]')).toBeTruthy());
    expect([...collage()!.querySelectorAll('[data-avatar]')].map((item) => item.getAttribute('data-avatar')))
      .toEqual(['employee', 'member', 'employee']);
    expect(inline.querySelectorAll('[data-avatar]')).toHaveLength(2);

    responses[employeesPath] = [{ ...leader, avatar: '' }, worker];
    await act(() => teamQueryClient.invalidateQueries({ queryKey: employeeDictionaryOptions('s1').queryKey }));
    await waitFor(() => expect(collage()?.querySelector('[data-avatar-preset="steins-gate/kurisu"]')).toBeNull());

    responses[squadsPath] = [{ ...row, member_count: 1, member_preview: [preview[0]] }];
    await act(() => teamQueryClient.invalidateQueries({ queryKey: squadAllListOptions('s1').queryKey }));
    await waitFor(() => expect(collage()?.querySelectorAll('[data-avatar]')).toHaveLength(1));
    expect(collage()?.querySelector('svg.lucide-users')).toBeTruthy();
  });

  it('lists squads, filters mine / archived, and lets the creator archive or delete after confirming', async () => {
    serve('member', {
      '/team/v1/spaces/s1/squads?include_archived=true': [squad('q1', 'Mine', 'u-bob'), squad('q2', 'Theirs', 'u-alice'),
        squad('q3', 'Old', 'u-bob', { archived_at: '2026-10-02T00:00:00Z' })],
      '/team/v1/spaces/s1/employees?include_archived=true': [],
    });
    api.del.mockResolvedValue({});
    render(<MemoryRouter><SpaceCatalogProvider><SquadsPage /></SpaceCatalogProvider></MemoryRouter>);
    expect(await screen.findByText('Theirs')).toBeTruthy();
    expect(screen.queryByText('Old')).toBeNull();
    // 只有自己建的那行有菜单（普通成员）
    expect(screen.getAllByRole('button', { name: 'page.rowMenu' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('radio', { name: /scope.archived/ }));
    expect(await screen.findByText('Old')).toBeTruthy();
    expect(screen.queryByText('Mine')).toBeNull();
    // 已归档的只剩「删除」，删除带 permanent
    openMenu('page.rowMenu');
    expect((await screen.findAllByRole('menuitem')).map((n) => n.textContent)).toEqual(['delete.action']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'delete.action' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/squads/q3?permanent=true'));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ description: 'delete.description' }));
    fireEvent.click(screen.getByRole('radio', { name: /scope.mine/ }));
    await waitFor(() => expect(screen.queryByText('Theirs')).toBeNull());
    openMenu('page.rowMenu');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'archive.action' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/squads/q1'));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ description: 'archive.description' }));
    fireEvent.click(screen.getByText('Mine'));
    expect(navigate).toHaveBeenCalledWith('/team/s1/squads/q1');
  });

  it('member column adds a +N circle for the members beyond the previewed ones', async () => {
    const preview = [sm('employee', 'e1', 'Ann'), sm('employee', 'e2', 'Ben'), sm('employee', 'e3', 'Cat')];
    serve('owner', {
      '/team/v1/spaces/s1/squads?include_archived=true': [squad('q1', 'Beta', 'u-bob', { member_count: 5, member_preview: preview })],
      '/team/v1/spaces/s1/employees': [],
    });
    render(<MemoryRouter><SpaceCatalogProvider><SquadsPage /></SpaceCatalogProvider></MemoryRouter>);
    await screen.findByText('Beta');
    expect(screen.getByText('+2')).toBeTruthy();
  });

  it('filters by leader / creator, sorts by name / members / created, toggles columns (Multica squads toolbar)', async () => {
    serve('owner', {
      '/team/v1/spaces/s1/squads?include_archived=true': [
        squad('q1', 'Beta', 'u-bob', { member_count: 1, created_at: '2026-10-03T00:00:00Z' }),
        squad('q2', 'Alpha', 'u-alice', { member_count: 4, leader_id: 'e-2', leader_name: 'Zed', created_at: '2026-10-01T00:00:00Z' }),
      ],
      '/team/v1/spaces/s1/employees?include_archived=true': [],
    });
    render(<MemoryRouter><SpaceCatalogProvider><SquadsPage /></SpaceCatalogProvider></MemoryRouter>);
    await screen.findByText('Alpha');
    const names = () => screen.getAllByRole('row').slice(1).map((r) => within(r).getAllByRole('cell')[0].textContent);
    // 默认按名称升序
    expect(names()).toEqual(['Alpha', 'Beta']);
    fireEvent.click(screen.getByRole('button', { name: 'table.members' }));
    expect(names()).toEqual(['Alpha', 'Beta']);
    expect(screen.getByRole('columnheader', { name: 'table.members' }).getAttribute('aria-sort')).toBe('descending');
    fireEvent.click(screen.getByRole('button', { name: 'table.members' }));
    expect(names()).toEqual(['Beta', 'Alpha']);

    fireEvent.keyDown(screen.getByRole('button', { name: 'list.filter' }), { key: 'Enter' });
    const panel = await screen.findByRole('menu', { name: 'list.filter' });
    fireEvent.click(within(panel).getByRole('menuitem', { name: 'table.leader' }));
    fireEvent.click(await screen.findByRole('option', { name: /Zed/ }));
    await waitFor(() => expect(names()).toEqual(['Alpha']));
    fireEvent.click(screen.getByRole('button', { name: 'list.clearFilters' }));
    await waitFor(() => expect(names()).toHaveLength(2));

    fireEvent.click(screen.getByRole('button', { name: 'list.display' }));
    fireEvent.click(await screen.findByRole('switch', { name: 'table.creator' }));
    expect(screen.queryByRole('columnheader', { name: 'table.creator' })).toBeNull();
  });

  it('shows an empty state with a create button when there are no squads', async () => {
    serve('member', { '/team/v1/spaces/s1/squads?include_archived=true': [], '/team/v1/spaces/s1/employees?include_archived=true': [] });
    render(<MemoryRouter><SpaceCatalogProvider><SquadsPage /></SpaceCatalogProvider></MemoryRouter>);
    expect(await screen.findByText('page.empty')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'page.new' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'page.new' }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('a squad archived in the list has only 删除 in its row menu, and is gone from 已归档 once deleted', async () => {
    let archived = [squad('q3', 'Old', 'u-bob', { archived_at: '2026-10-02T00:00:00Z' })];
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s1') return { id: 's1', name: 'Chip', role: 'member' };
      if (path === '/team/v1/spaces/s1/members') return [member('alice', 'owner'), member('bob', 'member')];
      if (path === '/team/v1/spaces/s1/squads?include_archived=true') return archived;
      if (path === '/team/v1/spaces/s1/employees?include_archived=true') return [];
      throw new Error(`unexpected ${path}`);
    });
    api.del.mockImplementation(async () => {
      archived = [];
      return {};
    });
    render(<MemoryRouter><SpaceCatalogProvider><SquadsPage /></SpaceCatalogProvider></MemoryRouter>);
    fireEvent.click(screen.getByRole('radio', { name: /scope.archived/ }));
    expect(await screen.findByText('Old')).toBeTruthy();
    openMenu('page.rowMenu');
    expect((await screen.findAllByRole('menuitem')).map((n) => n.textContent)).toEqual(['delete.action']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'delete.action' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/squads/q3?permanent=true'));
    await waitFor(() => expect(screen.queryByText('Old')).toBeNull());
  });

  it('取失败：显示失败页和重试，不写「还没有小队」；重试成功后列出', async () => {
    let fail = true;
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s1') return { id: 's1', name: 'Chip', role: 'member' };
      if (path === '/team/v1/spaces/s1/members') return [member('alice', 'owner'), member('bob', 'member')];
      if (path === '/team/v1/spaces/s1/employees?include_archived=true') return [];
      if (fail) throw new TeamApiError('node busy', 'x', 500);
      return [squad('q1', 'Core', 'u-bob')];
    });
    render(<MemoryRouter><SpaceCatalogProvider><SquadsPage /></SpaceCatalogProvider></MemoryRouter>);
    expect(await screen.findByText('page.loadFailedTitle', {}, { timeout: 4000 })).toBeTruthy();
    expect(screen.queryByText('page.empty')).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'state.retry' }));
    expect(await screen.findByText('Core')).toBeTruthy();
  });
});

describe('CreateSquadDialog', () => {
  it('previews the leader and extra members, then adds the members after creating', async ({ onTestFinished }) => {
    // Radix 会隐藏离开视口的选择器。jsdom 没有布局，给触发器和视口可见的尺寸。
    const geometry = [
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(16, 16, 200, 32)),
      vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1024),
      vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(768),
    ];
    onTestFinished(() => geometry.forEach((mock) => mock.mockRestore()));
    api.post.mockImplementation(async (path: string) => (path.endsWith('/squads') ? squad('q9', 'Core', 'u-bob') : {}));
    const onCreated = vi.fn();
    render(<IssueCatalogProvider spaceId="s1"><CreateSquadDialog open onOpenChange={() => {}} spaceId="s1" myId="u-bob" onCreated={onCreated}
      members={[member('alice', 'owner') as SpaceMember]}
      leaders={[emp('e1', 'Mine', 'u-bob'), emp('e2', 'Shared', 'u-alice')]} /></IssueCatalogProvider>);
    const avatar = screen.getByRole('button', { name: 'create.avatar' });
    expect(avatar.querySelector('[data-avatar="squad"]')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'create.submit' })).toHaveProperty('disabled', true);
    fireEvent.change(screen.getByLabelText('create.name'), { target: { value: ' Core ' } });

    fireEvent.click(screen.getByRole('button', { name: 'create.leader' }));
    const leaders = await screen.findByRole('listbox', { name: 'create.leader' });
    expect((await within(leaders).findAllByRole('option')).map((o) => o.textContent)).toEqual(['Mine', 'Shared']);
    expect(within(leaders).getByText('create.myEmployees')).toBeTruthy();
    fireEvent.click(within(leaders).getByRole('option', { name: 'Shared' }));
    await waitFor(() => expect(screen.queryByRole('listbox', { name: 'create.leader' })).toBeNull());
    expect(avatar.querySelectorAll('[data-avatar-collage] [data-avatar]')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'create.members' }));
    const extra = await screen.findByRole('listbox', { name: 'create.members' });
    // 队长不在成员候选里
    expect((await within(extra).findAllByRole('option')).map((o) => o.querySelector('.truncate')?.textContent)).toEqual(['ALICE', 'Mine']);
    fireEvent.click(within(extra).getByRole('option', { name: 'ALICE' }));
    fireEvent.click(within(extra).getByRole('option', { name: 'Mine' }));
    fireEvent.keyDown(extra, { key: 'Escape' });
    expect(avatar.querySelectorAll('[data-avatar-collage] [data-avatar]')).toHaveLength(3);

    fireEvent.click(screen.getByRole('button', { name: 'create.submit' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(api.post.mock.calls).toEqual([
      ['/team/v1/spaces/s1/squads', { name: 'Core', description: '', leader_id: 'e2', avatar: '' }],
      ['/team/v1/squads/q9/members', { member_type: 'member', member_id: 'u-alice', role: '' }],
      ['/team/v1/squads/q9/members', { member_type: 'employee', member_id: 'e1', role: '' }],
    ]);
  });
});

describe('SquadDetailPage', () => {
  const WORK = '/team/v1/spaces/s1/issues?assignee=squad%3Aq1&sort=updated_at&direction=desc&limit=9';
  const routes = (extra: Record<string, unknown> = {}) => ({
    [WORK]: { issues: [], total: 0 },
    '/team/v1/squads/q1': squad('q1', 'Core', 'u-bob', { can_manage: true, instructions: 'old', member_count: 2 }),
    '/team/v1/squads/q1/members': [sm('employee', 'e-lead', 'Lead', 'leader'), sm('employee', 'e-w', 'Worker', 'fe')],
    '/team/v1/squads/q1/members/status': [
      { member_type: 'employee', member_id: 'e-lead', status: 'idle', active_issues: [], last_active_at: null },
      { member_type: 'employee', member_id: 'e-w', status: 'working', last_active_at: null,
        active_issues: [{ issue_id: 'i1', identifier: 'CHIP-3', title: 'Fix', issue_status: 'in_progress' }] },
    ],
    '/team/v1/spaces/s1/employees?include_archived=true': [emp('e-lead', 'Lead', 'u-bob'), emp('e-w', 'Worker', 'u-bob'),
      emp('e-new', 'Newbie', 'u-bob'), emp('e-priv', 'Private', 'u-alice', false)],
    ...extra,
  });
  const renderIt = () => render(
    <MemoryRouter initialEntries={['/team/s1/squads/q1']}>
      <Routes><Route path="/team/:spaceId/squads/:squadId" element={<SpaceCatalogProvider><SquadDetailPage /></SpaceCatalogProvider>} /></Routes>
    </MemoryRouter>,
  );

  it('saves the collaboration mode from the radio group and omits the handoff limits copy', async () => {
    const path = '/team/v1/squads/q1';
    const data = routes();
    serve('member', data);
    api.patch.mockImplementation(async (_path, patch) => {
      data[path] = { ...data[path], ...patch };
    });
    renderIt();

    const group = await screen.findByRole('radiogroup', { name: 'handoff.mode' });
    expect(within(group).getByRole('radio', { name: 'handoff.leader', checked: true })).toBeTruthy();
    fireEvent.click(within(group).getByRole('radio', { name: 'handoff.direct' }));
    await within(group).findByRole('radio', { name: 'handoff.direct', checked: true });
    expect(api.patch).toHaveBeenCalledWith(path, { collaboration_mode: 'direct' });
    expect(screen.queryByText('handoff.limits')).toBeNull();
  });

  it('keeps a custom avatar and restores the member collage after reset', async () => {
    const extra = { can_manage: true, member_preview: [sm('employee', 'e-lead', 'Lead', 'leader')] };
    const path = '/team/v1/squads/q1';
    const data = routes({ [path]: squad('q1', 'Core', 'u-bob', { ...extra, avatar: '🚀' }) });
    serve('owner', data);
    api.patch.mockImplementation(async () => {
      Object.assign(data, { [path]: squad('q1', 'Core', 'u-bob', extra) });
      return {};
    });
    renderIt();
    const avatar = await screen.findByRole('button', { name: 'detail.changeAvatar' });
    expect(avatar.textContent).toContain('🚀');
    expect(avatar.querySelector('[data-avatar-collage]')).toBeNull();
    fireEvent.click(avatar);
    fireEvent.click(await screen.findByRole('button', { name: 'avatar.reset' }));
    expect(api.patch).toHaveBeenCalledWith(path, { avatar: '' });
    await waitFor(() => expect(avatar.querySelector('[data-avatar-collage] [data-avatar="employee"]')).toBeTruthy());
  });

  it('详情页：404 显示「未找到」页并能回列表；其他失败显示原因和重试', async () => {
    const at = () => render(
      <MemoryRouter initialEntries={['/team/s1/squads/q1']}>
        <Routes><Route path="/team/:spaceId/squads/:squadId" element={<SpaceCatalogProvider><SquadDetailPage /></SpaceCatalogProvider>} /></Routes>
      </MemoryRouter>,
    );
    let status = 404;
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s1') return { id: 's1', name: 'Chip', role: 'member' };
      if (path === '/team/v1/spaces/s1/members') return [member('alice', 'owner'), member('bob', 'member')];
      if (path === '/team/v1/squads/q1') throw new TeamApiError('squad not found', 'team_squad_not_found', status);
      return [];
    });
    at();
    expect(await screen.findByText('detail.notFoundTitle')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'detail.backToList' }));
    expect(navigate).toHaveBeenCalledWith('/team/s1/squads');
    cleanup();
    teamQueryClient.clear();
    status = 500;
    at();
    expect(await screen.findByText('detail.loadFailedTitle', {}, { timeout: 4000 })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'state.retry' })).toBeTruthy();
  });

  it('shows leader chip, live status and edits members', async () => {
    serve('member', routes());
    api.patch.mockResolvedValue({});
    api.post.mockResolvedValue({});
    api.del.mockResolvedValue({});
    renderIt();
    const leader = await screen.findByRole('listitem', { name: 'Lead' });
    expect(within(leader).getByText('members.leader')).toBeTruthy();
    // 队长没填角色时是「添加角色」链接，不是占位
    expect(within(leader).getByRole('button', { name: 'members.roleLabel' }).textContent).toBe('members.roleEmpty');
    // 查看、设为队长和移出统一收在行内菜单
    expect(within(leader).queryByRole('button', { name: 'members.viewEmployeeOf' })).toBeNull();
    expect(within(leader).queryByRole('button', { name: 'members.makeLeaderOf' })).toBeNull();
    expect(within(leader).queryByRole('button', { name: 'members.removeOf' })).toBeNull();
    openMenu('members.menu', within(leader));
    expect(await screen.findByRole('menuitem', { name: 'members.viewEmployee' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'members.remove' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'members.makeLeader' })).toBeNull();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    const worker = screen.getByRole('listitem', { name: 'Worker' });
    expect(within(worker).getByText('status.working')).toBeTruthy();
    expect(within(worker).getByText('CHIP-3')).toBeTruthy();
    expect(within(worker).getByText('Fix')).toBeTruthy();

    fireEvent.click(within(worker).getByRole('button', { name: 'members.roleLabel' }));
    const input = within(worker).getByRole('textbox', { name: 'members.roleLabel' });
    fireEvent.change(input, { target: { value: 'backend' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/squads/q1/members/employee/e-w',
      { role: 'backend' }));

    openMenu('members.menu', within(worker));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'members.makeLeader' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/squads/q1', { leader_id: 'e-w' }));
    // 菜单里的「移出」一次点击就移出，不再确认
    expect(within(worker).queryByRole('button', { name: 'members.viewEmployeeOf' })).toBeNull();
    expect(within(worker).queryByRole('button', { name: 'members.makeLeaderOf' })).toBeNull();
    openMenu('members.menu', within(worker));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'members.remove' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/squads/q1/members/employee/e-w'));
    expect(confirm).not.toHaveBeenCalled();

    // 添加成员：已在队里的不出现，调用不了的私有员工不出现（普通成员）
    fireEvent.click(screen.getByRole('button', { name: 'members.add' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'create.membersPlaceholder' }));
    const picker = within(dialog).getByRole('listbox', { name: 'create.membersPlaceholder', hidden: true });
    const bots = picker.querySelectorAll('[role="option"][data-value^="employee:"]');
    expect([...bots].map((option) => option.getAttribute('data-value'))).toEqual(['employee:e-new']);
    const search = within(dialog).getByPlaceholderText('addMember.search');
    fireEvent.change(search, { target: { value: 'newb' } });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(api.post).not.toHaveBeenCalledWith('/team/v1/squads/q1/members', expect.anything());
    expect(within(dialog).getByRole('button', { name: 'create.membersPlaceholder' }).textContent).toContain('Newbie');
    fireEvent.change(within(dialog).getByLabelText('addMember.role'), { target: { value: 'qa' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'addMember.add' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/squads/q1/members',
      { member_type: 'employee', member_id: 'e-new', role: 'qa' }));
  });

  it('没有页签：左栏按正文显示指引，点「编辑」在弹窗里改，改了没保存关窗先问', async () => {
    serve('member', routes());
    api.patch.mockResolvedValue({});
    renderIt();
    expect(await screen.findByRole('listitem', { name: 'Lead' })).toBeTruthy();
    expect(screen.queryByRole('tab')).toBeNull();
    const section = screen.getByRole('region', { name: 'instructions.title' });
    expect(within(section).getByText('old')).toBeTruthy();
    fireEvent.click(within(section).getByRole('button', { name: 'instructions.edit' }));
    const dialog = await screen.findByRole('dialog');
    const box = (await within(dialog).findByLabelText('instructions.title')) as InstructionsEd;
    // 旧的纯文本指令打开就原样显示，没动过不算有改动，也不存
    await waitFor(() => expect(box.editor.getText()).toBe('old'));
    expect(within(dialog).getByRole('button', { name: 'common.save' }).hasAttribute('disabled')).toBe(true);
    act(() => {
      box.editor.commands.focus('end');
      box.editor.commands.insertContent(' → Worker');
    });
    confirm.mockResolvedValueOnce(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'common.cancel' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'discard.title' })));
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/squads/q1', { instructions: 'old → Worker' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('不能管理的小队：指引只读显示，没有编辑；没写过指引时能管理的人看到「写指引」', async () => {
    serve('member', routes({ '/team/v1/squads/q1': squad('q1', 'Core', 'u-alice', { can_manage: false, instructions: 'old' }) }));
    renderIt();
    const section = await screen.findByRole('region', { name: 'instructions.title' });
    expect(within(section).getByText('old')).toBeTruthy();
    expect(within(section).queryByRole('button', { name: 'instructions.edit' })).toBeNull();
    const mode = screen.getByRole('radiogroup', { name: 'handoff.mode' });
    expect(within(mode).getAllByRole('radio').every((radio) => radio.hasAttribute('disabled'))).toBe(true);
    cleanup();
    teamQueryClient.clear();
    serve('member', routes({ '/team/v1/squads/q1': squad('q1', 'Core', 'u-bob', { can_manage: true, instructions: '' }) }));
    renderIt();
    const empty = await screen.findByRole('region', { name: 'instructions.title' });
    expect(within(empty).getByText('instructions.hint')).toBeTruthy();
    fireEvent.click(within(empty).getByRole('button', { name: 'instructions.write' }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('最近工作列出派给小队的任务，点一行进任务；没有任务时可新建', async () => {
    const issue = (id: string, n: number, title: string) => ({
      id, identifier: `CHIP-${n}`, title, status: 'todo', status_category: 'unstarted',
      updated_at: new Date(Date.now() - n * 60_000).toISOString(),
    });
    serve('member', routes({ [WORK]: { issues: [issue('i7', 7, 'Nav'), issue('i5', 5, 'Form')], total: 2 } }));
    renderIt();
    const work = await screen.findByRole('region', { name: 'work.title' });
    fireEvent.click(await within(work).findByRole('button', { name: /CHIP-7/ }));
    expect(navigate).toHaveBeenCalledWith('/team/s1/issues/i7');
    expect(within(work).getByRole('button', { name: /Form/ })).toBeTruthy();
    expect(within(work).getByRole('button', { name: 'work.viewAll' })).toBeTruthy();
    cleanup();
    teamQueryClient.clear();
    serve('member', routes());
    renderIt();
    const none = await screen.findByRole('region', { name: 'work.title' });
    expect(await within(none).findByText('work.empty')).toBeTruthy();
    expect(within(none).getByRole('button', { name: 'work.create' })).toBeTruthy();
    expect(within(none).queryByRole('button', { name: 'work.viewAll' })).toBeNull();
  });

  it('archives from the header menu, edits the description inline and links members', async () => {
    serve('member', routes({
      '/team/v1/squads/q1/members/status': [
        { member_type: 'employee', member_id: 'e-lead', status: 'idle', active_issues: [],
          last_active_at: new Date(Date.now() - 3 * 60_000).toISOString() },
        { member_type: 'employee', member_id: 'e-w', status: 'working', last_active_at: null,
          active_issues: [{ issue_id: 'i1', identifier: 'CHIP-3', title: 'Fix', issue_status: 'in_progress' }] },
      ],
    }));
    api.patch.mockResolvedValue({});
    api.del.mockResolvedValue({});
    renderIt();
    const leader = await screen.findByRole('listitem', { name: 'Lead' });
    // 空闲成员第三行是「最近活跃」，工作中的成员是在办任务（整行点了进任务）
    expect(within(leader).getByText('members.lastActive')).toBeTruthy();
    const worker = screen.getByRole('listitem', { name: 'Worker' });
    expect(within(worker).queryByText('members.lastActive')).toBeNull();
    fireEvent.click(within(worker).getByRole('button', { name: /CHIP-3/ }));
    expect(navigate).toHaveBeenCalledWith('/team/s1/issues/i1');
    // 数字员工名字点了进员工详情
    fireEvent.click(within(worker).getByRole('button', { name: 'Worker' }));
    expect(navigate).toHaveBeenCalledWith('/team/s1/employees/e-w');

    // 描述：Esc 放弃，点别处保存
    fireEvent.click(screen.getByRole('button', { name: 'detail.description' }));
    let box = screen.getByRole('textbox', { name: 'detail.description' });
    fireEvent.change(box, { target: { value: 'drop me' } });
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: 'detail.description' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'detail.description' }));
    box = screen.getByRole('textbox', { name: 'detail.description' });
    fireEvent.change(box, { target: { value: 'Ships the desktop' } });
    fireEvent.blur(box, { relatedTarget: document.body });
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/squads/q1', { description: 'Ships the desktop' }));
    expect(api.patch).toHaveBeenCalledTimes(1);

    // 归档收在页头「⋯」里，确认后回到列表
    expect(screen.queryByRole('button', { name: 'archive.action' })).toBeNull();
    openMenu('detail.menu');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'detail.archiveSquad' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/squads/q1'));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'archive.title', confirmVariant: 'destructive' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/team/s1/squads'));
  });

  it('「查看数字员工」从行内菜单进这名员工的详情', async () => {
    serve('member', routes());
    renderIt();
    const worker = await screen.findByRole('listitem', { name: 'Worker' });
    openMenu('members.menu', within(worker));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'members.viewEmployee' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith(expect.stringMatching(/\/employees\/e-w$/)));
  });

  it('removes a member from the row menu at once, with a toast and no dialog', async () => {
    serve('member', routes());
    api.del.mockResolvedValue({});
    vi.mocked(toast.success).mockClear();
    renderIt();
    const worker = await screen.findByRole('listitem', { name: 'Worker' });
    openMenu('members.menu', within(worker));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'members.remove' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/squads/q1/members/employee/e-w'));
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(toast.success).toHaveBeenCalledWith('toasts.memberRemoved');
  });

  it('an existing plain-text instruction opens unchanged: save stays off, closing does not ask, and nothing is written', async () => {
    const legacy = 'acc 旧指引第一行\n1) acc 第二行\n\n\nacc 隔了两个空行';
    serve('member', routes({ '/team/v1/squads/q1': squad('q1', 'Core', 'u-bob', { can_manage: true, instructions: legacy }) }));
    api.patch.mockResolvedValue({});
    renderIt();
    const section = await screen.findByRole('region', { name: 'instructions.title' });
    expect(within(section).getByText(/acc 旧指引第一行/)).toBeTruthy();
    fireEvent.click(within(section).getByRole('button', { name: 'instructions.edit' }));
    const dialog = await screen.findByRole('dialog');
    const box = (await within(dialog).findByLabelText('instructions.title')) as InstructionsEd;
    await waitFor(() => expect(box.editor.getText()).toContain('acc 旧指引第一行'));
    expect(within(dialog).getByRole('button', { name: 'common.save' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'common.cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(confirm).not.toHaveBeenCalled();
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('the squad header is a 「page.title › name」 breadcrumb, and archive is only in its 「⋯」 menu', async () => {
    serve('member', routes({ '/team/v1/squads/q1': squad('q1', 'Core', 'u-bob', { can_manage: true }) }));
    renderIt();
    await screen.findByRole('listitem', { name: 'Lead' });
    const header = document.querySelector('header') as HTMLElement;
    expect(within(header).getByRole('button', { name: 'page.title' })).toBeTruthy();
    expect(within(header).getByText('Core')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'archive.action' })).toBeNull();
    openMenu('detail.menu');
    expect(await screen.findByRole('menuitem', { name: 'detail.archiveSquad' })).toBeTruthy();
    // 「复制到团队空间…」也在这个菜单里，点了打开复制弹窗（弹窗本身见 spaces/__tests__/copyToSpaceDialog）
    fireEvent.click(screen.getByRole('menuitem', { name: 'detail.copyToSpace' }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('archived squad is read-only; its header menu only offers delete', async () => {
    serve('member', routes({
      '/team/v1/squads/q1': squad('q1', 'Core', 'u-bob', { can_manage: true, archived_at: '2026-10-02T00:00:00Z' }),
    }));
    api.del.mockResolvedValue({});
    renderIt();
    expect(await screen.findByText('detail.archived')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'members.add' })).toBeNull();
    openMenu('detail.menu');
    expect((await screen.findAllByRole('menuitem')).map((n) => n.textContent)).toEqual(['delete.action']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'delete.action' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/squads/q1?permanent=true'));
    expect(navigate).toHaveBeenCalledWith('/team/s1/squads');
  });
});
