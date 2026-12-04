// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { createHashRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WindowsTrayPanelHost } from '../WindowsTrayPanelHost';

const { auth } = vi.hoisted(() => ({
  auth: { canEnterApp: false, dataOwnerId: null as string | null, isAuthenticated: false },
}));

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('@/features/team/modeStore', () => ({ loadMode: vi.fn(), modeSpaceId: vi.fn() }));
vi.mock('../TrayPanel', () => ({
  TrayPanel: ({ spaceId }: { spaceId: string | null }) => <p>{spaceId ?? 'solo'}</p>,
  TrayPanelFooter: () => <button>Open Kwork</button>,
}));

afterEach(() => {
  cleanup();
  document.querySelector('iframe')?.remove();
  document.documentElement.removeAttribute('data-wallpaper-active');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Windows tray panel account', () => {
  it.each([
    { canEnterApp: true, dataOwnerId: 'awb-owner', path: '/cc-agent', text: 'solo' },
    { canEnterApp: true, dataOwnerId: 'awb-owner', path: '/team/demo/inbox', text: 'demo' },
    { canEnterApp: false, dataOwnerId: null, path: '/login', text: 'Open Kwork' },
  ])('renders the panel for $path with the current desktop account', async ({ canEnterApp, dataOwnerId, path, text }) => {
    Object.assign(auth, { canEnterApp, dataOwnerId });
    document.documentElement.setAttribute('data-wallpaper-active', 'true');
    const frame = document.createElement('iframe');
    document.body.append(frame);
    const child = frame.contentWindow!;
    vi.spyOn(child, 'close').mockImplementation(() => {});
    vi.spyOn(window, 'open').mockReturnValue(child);
    let onOpen: (() => void) | undefined;
    vi.stubGlobal('electronAPI', {
      windowsTrayPanel: {
        onOpen: (callback: () => void) => { onOpen = callback; return vi.fn(); },
        onClosed: () => vi.fn(),
        ready: vi.fn(),
      },
    });
    const router = createHashRouter([{ path: '*' }]);
    await router.navigate(path);
    render(<WindowsTrayPanelHost router={router} />);
    await act(async () => onOpen!());

    expect(child.document.body.textContent).toBe(text);
    expect(child.document.documentElement.hasAttribute('data-wallpaper-active')).toBe(false);
    router.dispose();
  });
});
