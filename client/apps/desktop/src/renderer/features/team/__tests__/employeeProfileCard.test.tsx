// @vitest-environment jsdom
/** 数字员工头像：点了进员工页（在按钮里让给按钮）、悬停 0.5 秒弹资料卡（引擎 · 模型、负载、Skills、所有者）。 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
}));
const nav = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o && 'n' in o ? `${k}(${String(o.n)})` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('react-router-dom', async (orig) => ({
  ...(await orig<typeof import('react-router-dom')>()),
  useNavigate: () => nav,
}));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'awb:alice' } }) }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));

import { IssueCatalogProvider } from '../issues/catalog';
import { TeamApiError } from '../api';
import { ActorAvatar } from '../avatar/ActorAvatar';
import { teamQueryClient } from '../query/client';

const EMP = {
  id: 'e1',
  space_id: 's1',
  name: 'Zed',
  avatar: '',
  description: 'reviews PRs',
  owner_id: 'u1',
  owner_name: 'Alice',
  engine: 'codex',
  model: 'gpt-6-sol',
  skills: [
    { id: 'k1', name: 'review', description: '', enabled: true },
    { id: 'k2', name: 'off-skill', description: '', enabled: false },
  ],
  archived_at: null as string | null,
};
let employee = EMP;

beforeEach(() => {
  nav.mockReset();
  api.get.mockReset();
  teamQueryClient.clear();
  employee = EMP;
  api.get.mockImplementation(async (path: string) => {
    if (path === '/team/v1/employees/e1') return employee;
    if (path.includes('/runs?status=active')) {
      return [
        { id: 'r1', employee_id: 'e1', status: 'running' },
        { id: 'r2', employee_id: 'e1', status: 'queued' },
        { id: 'r3', employee_id: 'other', status: 'running' },
      ];
    }
    if (path.endsWith('/members'))
      return [{ user_id: 'u1', role: 'owner', username: 'alice', display_name: 'Alice' }];
    if (path.endsWith('/employees'))
      return [{ id: 'e1', name: 'Zed', avatar: '', owner_id: 'u1', archived_at: null }];
    return [];
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const inSpace = (ui: React.ReactNode) =>
  render(
    <MemoryRouter initialEntries={['/team/s1/issues']}>
      <Routes>
        <Route
          path="/team/:spaceId/*"
          element={<IssueCatalogProvider spaceId="s1">{ui}</IssueCatalogProvider>}
        />
      </Routes>
    </MemoryRouter>,
  );

async function hover() {
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  vi.useFakeTimers();
  fireEvent.mouseEnter(document.querySelector('[data-employee-link="e1"]')!.parentElement!);
  expect(document.querySelector('[data-hover-card="employee"]')).toBeNull();
  act(() => vi.advanceTimersByTime(500));
  vi.useRealTimers();
}

describe('数字员工头像', () => {
  it('点头像进员工页；在按钮里时让给按钮', () => {
    const onRow = vi.fn();
    inSpace(
      <>
        <ActorAvatar name="Zed" type="employee" id="e1" />
        <button type="button" onClick={onRow}>
          <ActorAvatar name="Zed" type="employee" id="e1" />
        </button>
      </>,
    );
    const [link, inner] = Array.from(document.querySelectorAll('[data-employee-link="e1"]'));
    fireEvent.click(link);
    expect(nav).toHaveBeenCalledWith('/team/s1/employees/e1');
    nav.mockReset();
    fireEvent.click(inner);
    expect(nav).not.toHaveBeenCalled();
    expect(onRow).toHaveBeenCalled();
  });

  it('悬停 0.5 秒弹资料卡：引擎 · 模型、负载、启用的 Skills、所有者，「详情 →」进员工页', async () => {
    inSpace(<ActorAvatar name="Zed" type="employee" id="e1" hoverCard />);
    await hover();
    const card = await waitFor(() => {
      const el = document.querySelector('[data-hover-card="employee"]') as HTMLElement;
      expect(el.textContent).toContain('workload.working(1)');
      return el;
    });
    expect(card.textContent).toContain('Zed');
    expect(card.textContent).toContain('Codex · gpt-6-sol');
    expect(card.textContent).toContain('review');
    expect(card.textContent).not.toContain('off-skill');
    expect(card.textContent).toContain('Alice');
    expect(card.textContent).not.toContain('Claude');
    fireEvent.click(screen.getByRole('button', { name: 'profileCard.detailLink' }));
    expect(nav).toHaveBeenCalledWith('/team/s1/employees/e1');
  });

  it('能管的人看资料卡也没有「设置」按钮，只留「详情 →」', async () => {
    employee = { ...EMP, can_manage: true } as typeof EMP;
    inSpace(<ActorAvatar name="Zed" type="employee" id="e1" hoverCard />);
    await hover();
    await waitFor(() => {
      const el = document.querySelector('[data-hover-card="employee"]') as HTMLElement;
      expect(el.textContent).toContain('Zed');
    });
    expect(screen.queryByRole('button', { name: 'profileCard.settings' })).toBeNull();
    expect(screen.getByRole('button', { name: 'profileCard.detailLink' })).toBeTruthy();
  });

  it('已归档的写已归档、没有「详情 →」', async () => {
    employee = { ...EMP, engine: 'claude', model: 'm1', archived_at: '2026-01-01' };
    inSpace(<ActorAvatar name="Zed" type="employee" id="e1" hoverCard />);
    await hover();
    const card = await waitFor(() => {
      const el = document.querySelector('[data-hover-card="employee"]') as HTMLElement;
      expect(el.textContent).toContain('Claude Code');
      return el;
    });
    expect(card.textContent).toContain('Claude Code · m1');
    expect(card.textContent).toContain('profileCard.archived');
    expect(screen.queryByRole('button', { name: 'profileCard.detailLink' })).toBeNull();
  });

  it('取不到员工时写不可用', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/employees/e1') throw new TeamApiError('gone', 'not_found', 404);
      return [];
    });
    inSpace(<ActorAvatar name="Zed" type="employee" id="e1" hoverCard />);
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    vi.useFakeTimers();
    fireEvent.mouseEnter(document.querySelector('[data-employee-link="e1"]')!.parentElement!);
    act(() => vi.advanceTimersByTime(500));
    vi.useRealTimers();
    await screen.findByText('profileCard.unavailable');
  });
});
