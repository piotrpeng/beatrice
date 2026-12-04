// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ banner: vi.fn(), syncMode: vi.fn(), syncPalette: vi.fn(() => () => {}) }));
vi.mock('@/features/team/inbox/useInboxBanner', () => ({ useInboxBanner: h.banner }));
vi.mock('@/hooks/useNotificationSettings', () => ({ syncNotificationsEnabledToMain: h.syncMode }));
vi.mock('@/lib/chibiToastPalette', () => ({ syncChibiToastPaletteToMain: h.syncPalette }));

import { DesktopNotificationSync } from '../DesktopNotificationSync';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('DesktopNotificationSync', () => {
  it('syncs the chibi mode and theme colors to main, and listens for Team inbox items in the main window', () => {
    render(<DesktopNotificationSync />);
    expect(h.syncMode).toHaveBeenCalledTimes(1);
    expect(h.syncPalette).toHaveBeenCalledTimes(1);
    expect(h.banner).toHaveBeenCalled();
  });

  it.each(['?teamIssueWindow=1', '?secondaryWindow=1&bootSession=s1'])('does not pop Team inbox items from an auxiliary window (%s)', (search) => {
    window.history.replaceState(null, '', `/${search}`);
    render(<DesktopNotificationSync />);
    expect(h.syncMode).toHaveBeenCalledTimes(1);
    expect(h.banner).not.toHaveBeenCalled();
  });
});
