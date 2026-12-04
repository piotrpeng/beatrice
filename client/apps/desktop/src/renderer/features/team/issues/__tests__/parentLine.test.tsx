// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { get } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('../catalog', async (orig) => ({ ...((await orig()) as object), useIssueCatalog: () => ({ status: () => undefined }) }));

import { teamQueryClient } from '../../query/client';
import { ParentLine } from '../detail/ParentLine';
import type { TeamIssue } from '../types';

const PARENT = { id: 'p1', space_id: 's1', identifier: 'ACM-7', title: 'Ship it', status: 'todo' } as TeamIssue;

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>;
}

afterEach(() => {
  cleanup();
  teamQueryClient.clear();
});

describe('ParentLine', () => {
  it('显示「属于父任务」+ 编号 + 标题 + 完成进度，点一下回父任务', async () => {
    get.mockResolvedValue({ issues: [], groups: [{ stage: null, issue_ids: [], total: 3, closed: 1 }, { stage: 1, issue_ids: [], total: 1, closed: 1 }] });
    render(
      <MemoryRouter initialEntries={['/team/s1/issues/c1']}>
        <Routes>
          <Route path="*" element={<><ParentLine parent={PARENT} /><Where /></>} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByText('sourceContext.subIssueOf')).toBeTruthy();
    expect(screen.getByText('ACM-7')).toBeTruthy();
    expect(screen.getByText('Ship it')).toBeTruthy();
    await waitFor(() => expect(document.querySelector('[data-parent-progress]')?.textContent).toBe('2/4'));
    expect(get).toHaveBeenCalledWith('/team/v1/issues/p1/children', expect.any(AbortSignal));
    fireEvent.click(document.querySelector('[data-parent-line]')!);
    expect(screen.getByTestId('where').textContent).toMatch(/issues\/p1$/);
  });

  it('父任务没有子任务计数时不画进度', async () => {
    get.mockResolvedValue({ issues: [], groups: [] });
    render(<MemoryRouter><ParentLine parent={PARENT} /></MemoryRouter>);
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(document.querySelector('[data-parent-progress]')).toBeNull();
  });

  it('子任务完成后进度随之变：重新取到的完成数直接换上', async () => {
    get.mockResolvedValueOnce({ issues: [], groups: [{ stage: null, issue_ids: [], total: 3, closed: 1 }, { stage: 1, issue_ids: [], total: 1, closed: 1 }] });
    render(<MemoryRouter initialEntries={['/team/s1/issues/c1']}><ParentLine parent={PARENT} /></MemoryRouter>);
    await waitFor(() => expect(document.querySelector('[data-parent-progress]')?.textContent).toBe('2/4'));
    get.mockResolvedValueOnce({ issues: [], groups: [{ stage: null, issue_ids: [], total: 3, closed: 2 }, { stage: 1, issue_ids: [], total: 1, closed: 1 }] });
    await act(async () => {
      await teamQueryClient.invalidateQueries();
    });
    await waitFor(() => expect(document.querySelector('[data-parent-progress]')?.textContent).toBe('3/4'));
  });
});
