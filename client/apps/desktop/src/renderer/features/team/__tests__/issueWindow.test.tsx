// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toastInfo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/toast', () => ({ toast: { info: toastInfo, error: vi.fn(), success: vi.fn() } }));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => <div>window-controls</div> }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { TeamIssueWindowLayout } from '../TeamIssueWindowLayout';

function open(initial: string) {
  const router = createMemoryRouter(
    [
      {
        path: 'team/:spaceId',
        element: <TeamIssueWindowLayout />,
        children: [
          { path: 'issues/:issueId', element: <div>issue-detail</div> },
          { path: 'projects/:projectId', element: <div>project-page</div> },
          { path: 'issues', element: <div>issue-list</div> },
        ],
      },
    ],
    { initialEntries: [initial] },
  );
  render(<RouterProvider router={router} />);
  return router;
}

describe('Team 任务详情弹出窗', () => {
  beforeEach(() => {
    window.electronAPI = { platform: 'win32' } as typeof window.electronAPI;
    window.close = vi.fn();
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('只渲染任务详情，没有导航栏', () => {
    open('/team/s1/issues/i1');
    expect(screen.getByText('issue-detail')).toBeTruthy();
    expect(screen.queryByRole('navigation')).toBeNull();
  });

  it('点到别的页面时留在原任务并提示去主窗口', async () => {
    const router = open('/team/s1/issues/i1');
    await act(() => router.navigate('/team/s1/projects/p1'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/team/s1/issues/i1'));
    expect(toastInfo).toHaveBeenCalledWith('window.mainOnly');
    expect(screen.queryByText('project-page')).toBeNull();
  });

  it('删除任务后跳到任务列表时直接关窗', async () => {
    const router = open('/team/s1/issues/i1');
    await act(() => router.navigate('/team/s1/issues'));
    await waitFor(() => expect(window.close).toHaveBeenCalled());
  });
});
