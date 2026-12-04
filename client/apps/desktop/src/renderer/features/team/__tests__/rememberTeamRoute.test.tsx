// @vitest-environment jsdom
import { render, waitFor } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom';
import { beforeEach, describe, expect, it } from 'vitest';

import { useRememberTeamRoute } from '../TeamLayout';
import { loadRoute, teamMode } from '../modeStore';
import { SKIP_ROUTE_MEMORY } from '../nav';

function Probe() {
  useRememberTeamRoute('u1', 's1');
  return <Outlet />;
}

function setup(initial: string) {
  const router = createMemoryRouter(
    [
      {
        path: '/team/:spaceId',
        element: <Probe />,
        children: [
          { path: 'issues', element: <p>list</p> },
          { path: 'issues/:issueId', element: <p>detail</p> },
          { path: 'inbox', element: <p>inbox</p> },
        ],
      },
    ],
    { initialEntries: [initial] },
  );
  render(<RouterProvider router={router} />);
  return router;
}

describe('remember team route', () => {
  beforeEach(() => localStorage.clear());

  it('remembers the page the user is on, detail pages included', async () => {
    const router = setup('/team/s1/inbox');
    await router.navigate('/team/s1/issues/i1');
    await waitFor(() => expect(loadRoute('u1', teamMode('s1'))).toBe('/team/s1/issues/i1'));
  });

  it('does not overwrite the remembered page with the landing after a task is deleted', async () => {
    const router = setup('/team/s1/issues/i1');
    await waitFor(() => expect(loadRoute('u1', teamMode('s1'))).toBe('/team/s1/issues/i1'));
    // 删任务：详情页跳到列表，带 SKIP_ROUTE_MEMORY，不记
    await router.navigate('/team/s1/issues', { state: SKIP_ROUTE_MEMORY });
    expect(router.state.location.pathname).toBe('/team/s1/issues');
    expect(loadRoute('u1', teamMode('s1'))).toBe('/team/s1/issues/i1');
    // 之后用户正常点进别的页面，照常记
    await router.navigate('/team/s1/inbox');
    await waitFor(() => expect(loadRoute('u1', teamMode('s1'))).toBe('/team/s1/inbox'));
  });
});
