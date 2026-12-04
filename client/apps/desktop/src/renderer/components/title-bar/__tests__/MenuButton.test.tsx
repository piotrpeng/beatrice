// @vitest-environment jsdom
// Modified by the Kwork project.

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/lib/checkForUpdateWithToast', () => ({
  checkForUpdateWithToast: vi.fn(),
}));

vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));

import { MenuButton } from '@/components/title-bar/MenuButton';
import { toast } from '@/lib/toast';

function renderMenu(path = '/') {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/" element={<MenuButton />} />
        <Route path="/team/:spaceId/inbox" element={<MenuButton />} />
        <Route path="/settings" element={<div>Settings</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('MenuButton tooltip and dropdown interaction', () => {
  it('dismisses the tooltip when the menu opens', async () => {
    const user = userEvent.setup();
    renderMenu();

    const trigger = screen.getByRole('button', { name: 'titleBar.menu' });
    await user.hover(trigger);

    expect((await screen.findByRole('tooltip')).textContent).toContain('titleBar.menu');

    await user.click(trigger);

    expect(screen.getByRole('menu')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
  });
});

describe('MenuButton help manual', () => {
  it.each(['/', '/team/demo/inbox'])('opens the connected server help manual from %s', async (path) => {
    const openExternal = vi.fn().mockResolvedValue({ success: true });
    vi.stubGlobal('electronAPI', {
      awb: { get: vi.fn().mockResolvedValue({ controlPlaneUrl: 'https://cp.example.test/kwork/' }) },
      openExternal,
    });
    const user = userEvent.setup();
    renderMenu(path);

    await user.click(screen.getByRole('button', { name: 'titleBar.menu' }));
    const items = screen.getAllByRole('menuitem');
    const help = screen.getByRole('menuitem', { name: 'titleBar.menuItems.help' });
    const manual = screen.getByRole('menuitem', { name: 'titleBar.menuItems.helpManual' });
    expect(items[items.indexOf(help) + 1]).toBe(manual);
    await user.click(manual);

    await waitFor(() => expect(openExternal).toHaveBeenCalledExactlyOnceWith('https://cp.example.test/kwork/help/'));
    expect(screen.queryByText('Settings')).toBeNull();
  });

  it('reports a failure if the browser cannot be opened', async () => {
    vi.stubGlobal('electronAPI', {
      awb: { get: vi.fn().mockResolvedValue({ controlPlaneUrl: 'https://cp.example.test' }) },
      openExternal: vi.fn().mockResolvedValue({ success: false }),
    });
    const user = userEvent.setup();
    renderMenu();

    await user.click(screen.getByRole('button', { name: 'titleBar.menu' }));
    await user.click(screen.getByRole('menuitem', { name: 'titleBar.menuItems.helpManual' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('titleBar.helpManualOpenFailed'));
  });
});
