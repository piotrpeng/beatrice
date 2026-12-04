// @vitest-environment jsdom
/**
 * 成员头像、成员详情、悬停资料卡、命令面板「成员」组（照 Multica members/*、common/actor-avatar、search-command）。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../query/client';
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));
const nav = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o && 'count' in o ? `${k}(${String(o.count)})` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('react-router-dom', async (orig) => ({ ...(await orig<typeof import('react-router-dom')>()), useNavigate: () => nav }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'awb:alice' } }) }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('@/hooks/useTheme', () => ({ useTheme: () => ({ theme: 'light', setTheme: vi.fn() }) }));
vi.mock('../issues/IssuesView', () => ({
  IssuesView: ({ fixed, onCreate }: { fixed: unknown; onCreate?: (d: Record<string, unknown>) => void }) => (
    <div data-testid="issues" data-fixed={JSON.stringify(fixed)}>
      <button type="button" onClick={() => onCreate?.({ status: 'in_progress' })}>
        group-plus
      </button>
    </div>
  ),
}));
vi.mock('../issues/CreateIssueDialog', () => ({
  CreateIssueDialog: ({ open, defaults }: { open: boolean; defaults?: Record<string, unknown> }) =>
    open ? <div role="dialog" aria-label="create-issue">{JSON.stringify(defaults)}</div> : null,
}));

import { IssueCatalogProvider, SpaceCatalogProvider } from '../issues/catalog';
import { ActorAvatar } from '../avatar/ActorAvatar';
import { MemberHoverCard } from '../members/MemberBits';
import { MemberDetailPage } from '../pages/MemberDetailPage';
import { filterMembers, TeamSearch } from '../search/TeamSearch';
import type { SpaceMember } from '../employees/types';

const PNG = 'data:image/png;base64,AAAA';
const MEMBERS = [
  { space_id: 's1', user_id: 'u1', role: 'owner', username: 'alice', display_name: 'Alice', avatar: PNG, kind: 'human' },
  { space_id: 's1', user_id: 'u2', role: 'member', username: 'bob', display_name: 'Bob', avatar: '', kind: 'human' },
  { space_id: 's1', user_id: 'e9', role: 'member', username: 'emp-x', display_name: 'Robo', kind: 'ai' },
];
const EMPLOYEES = [
  { id: 'e1', name: 'Zed', avatar: '', description: 'reviews PRs', owner_id: 'u1', archived_at: null },
  { id: 'e2', name: 'Ann', avatar: '', owner_id: 'u1', archived_at: null },
  { id: 'e3', name: 'Old', avatar: '', owner_id: 'u1', archived_at: '2026-01-01' },
  { id: 'e4', name: 'Kim', avatar: '', owner_id: 'u1', archived_at: null },
];

beforeEach(() => {
  teamQueryClient.clear();
  nav.mockReset();
  api.get.mockReset();
  api.get.mockImplementation(async (path: string) => {
    if (path.endsWith('/members')) return MEMBERS;
    if (path.endsWith('/employees') || path.endsWith('/employees?include_archived=true')) return EMPLOYEES;
    if (path === '/team/v1/me') return { id: 'u1', username: 'alice', display_name: 'Alice' };
    return [];
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const inSpace = (ui: React.ReactNode, path = '/team/s1/issues') =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/team/:spaceId/*" element={<IssueCatalogProvider spaceId="s1">{ui}</IssueCatalogProvider>} />
      </Routes>
    </MemoryRouter>,
  );

describe('成员头像', () => {
  it('显示本人在 Server 上的头像，点了进成员详情；在按钮里时让给按钮', async () => {
    const onRow = vi.fn();
    inSpace(
      <>
        <ActorAvatar name="Alice" type="member" id="u1" />
        <button type="button" onClick={onRow}>
          <ActorAvatar name="Alice" type="member" id="u1" />
        </button>
        <ActorAvatar name="Bob" type="member" id="u2" />
      </>,
    );
    await waitFor(() => expect(document.querySelectorAll('img[src^="data:image/png"]').length).toBe(2));
    const [link, inner] = Array.from(document.querySelectorAll('[data-member-link="u1"]'));
    fireEvent.click(link);
    expect(nav).toHaveBeenCalledWith('/team/s1/members/u1');
    nav.mockReset();
    fireEvent.click(inner);
    expect(nav).not.toHaveBeenCalled();
    expect(onRow).toHaveBeenCalled();
    // 没设头像的照旧首字母
    expect(document.querySelector('[data-member-link="u2"]')?.textContent).toBe('B');
  });

  it('成员和员工头像的资料卡贴合头像，文字链接沿用行内布局', () => {
    const { container } = inSpace(
      <>
        <ActorAvatar name="Alice" type="member" id="u1" hoverCard />
        <ActorAvatar name="Zed" type="employee" id="e1" hoverCard />
        <MemberHoverCard userId="u1">
          <span data-testid="requester-name">Alice</span>
        </MemberHoverCard>
      </>,
    );
    for (const selector of ['[data-member-link="u1"]', '[data-employee-link="e1"]']) {
      const trigger = container.querySelector(selector)!.parentElement!;
      expect(trigger.classList.contains('inline-flex')).toBe(true);
    }
    expect(screen.getByTestId('requester-name').parentElement!.classList.contains('inline')).toBe(true);
  });

  it('悬停 0.5 秒弹资料卡：名字、角色、名下没归档的数字员工（前两个，其余写另有几个）', async () => {
    inSpace(
      <MemberHoverCard userId="u1">
        <span data-testid="face">A</span>
      </MemberHoverCard>,
    );
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/team/v1/spaces/s1/employees?include_archived=true'));
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    vi.useFakeTimers();
    fireEvent.mouseEnter(screen.getByTestId('face').parentElement!);
    expect(document.querySelector('[data-hover-card="member"]')).toBeNull();
    act(() => vi.advanceTimersByTime(500));
    const card = document.querySelector('[data-hover-card="member"]') as HTMLElement;
    expect(card).toBeTruthy();
    expect(card.textContent).toContain('Alice');
    expect(card.textContent).toContain('roles.owner');
    expect(card.textContent).toContain('member.employees(3)');
    expect(card.textContent).toContain('Ann');
    expect(card.textContent).toContain('Kim');
    expect(card.textContent).not.toContain('Zed');
    expect(card.textContent).toContain('member.moreEmployees(1)');
    fireEvent.click(screen.getByText('Ann'));
    expect(nav).toHaveBeenCalledWith('/team/s1/employees/e2');
  });
});

describe('成员详情页', () => {
  const page = (userId: string) =>
    render(
      <MemoryRouter initialEntries={[`/team/s1/members/${userId}`]}>
        <Routes>
          <Route path="/team/:spaceId/members/:userId" element={<SpaceCatalogProvider><MemberDetailPage /></SpaceCatalogProvider>} />
        </Routes>
      </MemoryRouter>,
    );

  it('头像、名字、角色、名下数字员工，下面是分给他 / 他建的任务', async () => {
    page('u1');
    const header = await screen.findByTestId('member-detail');
    expect(header.querySelector('img')?.getAttribute('src')).toBe(PNG);
    expect(header.textContent).toContain('Alice');
    expect(header.textContent).toContain('roles.owner');
    expect(header.textContent).toContain('members.you');
    expect(header.textContent).not.toContain('Old');
    fireEvent.click(screen.getByRole('button', { name: /Zed/ }));
    expect(nav).toHaveBeenCalledWith('/team/s1/employees/e1');
    expect(JSON.parse(screen.getByTestId('issues').dataset.fixed!)).toEqual({ assignee: ['member:u1'] });
    fireEvent.click(screen.getByRole('tab', { name: 'member.work.created' }));
    await waitFor(() => expect(JSON.parse(screen.getByTestId('issues').dataset.fixed!)).toEqual({ creator: ['member:u1'] }));
  });

  it('任务列表组头的「+」打开新建任务，状态已按那一组预填', async () => {
    page('u1');
    await screen.findByTestId('member-detail');
    expect(screen.queryByRole('dialog', { name: 'create-issue' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'group-plus' }));
    expect((await screen.findByRole('dialog', { name: 'create-issue' })).textContent).toContain('"status":"in_progress"');
  });

  it('名册没回来前画骨架（不闪「未找到」），回来后换成资料', async () => {
    const pending: (() => void)[] = [];
    api.get.mockImplementation(
      (path: string) =>
        new Promise((resolve) => {
          pending.push(() => resolve(path.endsWith('/members') ? MEMBERS : path.endsWith('/employees') ? EMPLOYEES : path === '/team/v1/me' ? { id: 'u1', username: 'alice', display_name: 'Alice' } : []));
        }),
    );
    page('u1');
    expect(screen.getByRole('status', { name: 'state.loading' })).toBeTruthy();
    expect(screen.queryByText('member.notFound')).toBeNull();
    pending.forEach((r) => r());
    expect(await screen.findByTestId('member-detail')).toBeTruthy();
  });

  it('不在这个团队空间的人：未找到', async () => {
    page('nobody');
    expect(await screen.findByText('member.notFound')).toBeTruthy();
  });
});

describe('命令面板「成员」组', () => {
  const m = (user_id: string, display_name: string, role: SpaceMember['role'] = 'member', kind: SpaceMember['kind'] = 'human') =>
    ({ user_id, display_name, username: display_name.toLowerCase(), role, kind }) as SpaceMember;

  it('照 Multica matchesMember：名字 / 用户名包含，3 个字母起认角色和「members」一类词，数字员工不列，最多 10 个', () => {
    const list = [m('1', 'Alice', 'owner'), m('2', 'Bob'), m('3', 'Robo', 'member', 'ai')];
    expect(filterMembers(list, 'ali').map((x) => x.user_id)).toEqual(['1']);
    expect(filterMembers(list, 'ob').map((x) => x.user_id)).toEqual(['2']);
    expect(filterMembers(list, 'own').map((x) => x.user_id)).toEqual(['1']);
    expect(filterMembers(list, 'ow')).toEqual([]);
    expect(filterMembers(list, 'mem').map((x) => x.user_id)).toEqual(['1', '2']);
    expect(filterMembers(list, '成员').map((x) => x.user_id)).toEqual(['1', '2']);
    expect(filterMembers(list, '')).toEqual([]);
    expect(filterMembers(Array.from({ length: 12 }, (_, i) => m(String(i), `P${i}`)), 'people')).toHaveLength(10);
  });

  it('开始输入时取名册，选中成员进成员详情', async () => {
    render(
      <MemoryRouter>
        <IssueCatalogProvider spaceId="s1">
          <TeamSearch spaceId="s1" pages={[]} />
        </IssueCatalogProvider>
      </MemoryRouter>,
    );
    act(() => {
      fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true });
    });
    const input = await screen.findByRole('combobox');
    // 字典（IssueCatalogProvider）挂载时已取过一次名册，这里不再卡「没取过」，只看输入后搜索真的要到名册
    fireEvent.change(input, { target: { value: 'bob' } });
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/team/v1/spaces/s1/members'));
    expect(await screen.findByText('search.groups.members')).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(nav).toHaveBeenCalledWith('/team/s1/members/u2');
  });
});
