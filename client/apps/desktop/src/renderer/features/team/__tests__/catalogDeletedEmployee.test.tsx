// @vitest-environment jsdom
/**
 * BEAT-27：删掉的数字员工，团队字典仍能按 id 给出名字（历史评论的作者名不变空）；选择器、列表里不出现。
 */
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../query/client';
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'awb:alice' } }) }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));

import { IssueCatalogProvider, useIssueCatalog } from '../issues/catalog';

const LIVE = [{ id: 'e1', name: 'Ann', avatar: '', owner_id: 'u1', archived_at: null }];
const GONE = { id: 'e9', name: 'Reviewer', avatar: '', owner_id: 'u1', archived_at: null, deleted_at: '2026-11-01T00:00:00Z' };

function Probe() {
  const catalog = useIssueCatalog();
  return (
    <>
      <span data-testid="name">{catalog.actorName('employee', 'e9')}</span>
      <span data-testid="selectable">{catalog.employees.map((e) => e.name).join(',')}</span>
    </>
  );
}

beforeEach(() => {
  teamQueryClient.clear();
  api.get.mockReset();
  api.get.mockImplementation(async (path: string) => {
    if (path.includes('include_deleted=true')) return [...LIVE, GONE];
    if (path.includes('/employees')) return LIVE;
    if (path === '/team/v1/me') return { id: 'u1', username: 'alice', display_name: 'Alice' };
    return [];
  });
});
afterEach(() => cleanup());

describe('团队字典里的已删除数字员工', () => {
  it('按 id 取到已删除员工的名字，选择器列表里没有它', async () => {
    render(
      <MemoryRouter>
        <IssueCatalogProvider spaceId="s1">
          <Probe />
        </IssueCatalogProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByTestId('name').textContent).toBe('Reviewer'));
    expect(screen.getByTestId('selectable').textContent).toBe('Ann');
    const paths = api.get.mock.calls.map((c) => c[0] as string);
    expect(paths.some((p) => p.endsWith('/employees?include_archived=true&include_deleted=true'))).toBe(true);
    expect(paths.some((p) => p.endsWith('/employees?include_archived=true'))).toBe(true);
  });
});
