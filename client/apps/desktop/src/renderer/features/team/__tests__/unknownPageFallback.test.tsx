// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom';
import { describe, expect, it } from 'vitest';

import { teamRoute } from '../routes';

/** 真路由表的子页面换成占位内容，只保留路径结构（含 `*` 兜底）。 */
function routesWithStubPages() {
  const shell = teamRoute.children?.[0];
  const leaves = shell?.children ?? [];
  return [
    {
      path: 'team/:spaceId',
      element: <Outlet />,
      children: [
        {
          errorElement: shell?.errorElement,
          children: leaves.map((r) => (r.path === '*' ? r : { path: r.path, index: r.index, element: <p data-testid="stub">{r.path ?? 'index'}</p> })),
        },
      ],
    },
  ];
}

describe('team unknown sub-route fallback', () => {
  it('sends an unknown page under a space to that space inbox, not a relative loop', async () => {
    const router = createMemoryRouter(routesWithStubPages(), { initialEntries: ['/team/s1/automations'] });
    render(<RouterProvider router={router} />);
    await waitFor(() => expect(router.state.location.pathname).toBe('/team/s1/inbox'));
    expect(screen.getByTestId('stub')).toBeTruthy();
  });
});
