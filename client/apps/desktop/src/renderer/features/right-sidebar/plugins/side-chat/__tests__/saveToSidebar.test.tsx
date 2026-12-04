// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  get: vi.fn(),
  promoteSideChat: vi.fn(async () => undefined),
  toastError: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/lib/sessionService', () => ({
  get: h.get,
  promoteSideChat: h.promoteSideChat,
}));
vi.mock('@/features/cc-agent/CCAgentSessionView', () => ({
  CCAgentSessionView: ({ isSideChatView }: { isSideChatView?: boolean }) =>
    <span data-testid="embedded-chat">{String(isSideChatView)}</span>,
}));
vi.mock('@/lib/toast', () => ({ toast: { error: h.toastError } }));

import { ApiError } from '@/lib/httpClient';
import { emitPatch } from '@/lib/sessionsBus';
import { SideChatTabBody } from '../index';
import type { TabKindHostContext } from '../../../types';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const ctx = { sessionId: 'host-1', patchState: vi.fn() } as unknown as TabKindHostContext;

function rows(sideChatSource: string, userSendAt: string | null = '2026-11-04T00:00:00.000Z') {
  h.get.mockImplementation(async (id: string) =>
    id === 'side-1' ? { id, source: sideChatSource, userSendAt } : { id, title: 'Host' },
  );
}

describe('side chat: save to sidebar', () => {
  it('promotes the side chat and switches to the saved label', async () => {
    rows('side-chat');
    render(<SideChatTabBody state={{ sessionId: 'side-1' }} ctx={ctx} active />);

    fireEvent.click(await screen.findByRole('button', { name: 'rightSidebar.tabs.sideChat.saveToSidebar' }));

    await waitFor(() => expect(h.promoteSideChat).toHaveBeenCalledWith('side-1'));
    expect(await screen.findByText('rightSidebar.tabs.sideChat.saved')).toBeTruthy();
    expect(screen.getByTestId('embedded-chat').textContent).toBe('true');
    expect(screen.queryByRole('button', { name: 'rightSidebar.tabs.sideChat.saveToSidebar' })).toBeNull();
  });

  it('shows the saved label for a side chat that was already promoted', async () => {
    rows('desktop');
    render(<SideChatTabBody state={{ sessionId: 'side-1' }} ctx={ctx} active />);

    expect(await screen.findByText('rightSidebar.tabs.sideChat.saved')).toBeTruthy();
    expect(screen.getByTestId('embedded-chat').textContent).toBe('true');
    expect(screen.queryByRole('button', { name: 'rightSidebar.tabs.sideChat.saveToSidebar' })).toBeNull();
  });

  it('hides the save button until the side chat sends its first message', async () => {
    rows('side-chat', null);
    render(<SideChatTabBody state={{ sessionId: 'side-1' }} ctx={ctx} active />);

    await waitFor(() => expect(h.get).toHaveBeenCalledWith('side-1'));
    await act(async () => {});
    expect(screen.queryByRole('button', { name: 'rightSidebar.tabs.sideChat.saveToSidebar' })).toBeNull();

    act(() => emitPatch('other', { userSendAt: '2026-11-04T00:00:00.000Z' }));
    expect(screen.queryByRole('button', { name: 'rightSidebar.tabs.sideChat.saveToSidebar' })).toBeNull();

    act(() => emitPatch('side-1', { userSendAt: '2026-11-04T00:00:00.000Z' }));
    expect(await screen.findByRole('button', { name: 'rightSidebar.tabs.sideChat.saveToSidebar' })).toBeTruthy();
  });

  it('asks for a first message when main still finds the side chat empty', async () => {
    rows('side-chat');
    h.promoteSideChat.mockRejectedValueOnce(new ApiError('PRECONDITION_FAILED', 0, 'empty'));
    render(<SideChatTabBody state={{ sessionId: 'side-1' }} ctx={ctx} active />);

    fireEvent.click(await screen.findByRole('button', { name: 'rightSidebar.tabs.sideChat.saveToSidebar' }));

    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith('rightSidebar.tabs.sideChat.saveNeedsMessage'));
    expect(screen.queryByText('rightSidebar.tabs.sideChat.saved')).toBeNull();
    expect(screen.getByRole('button', { name: 'rightSidebar.tabs.sideChat.saveToSidebar' })).toBeTruthy();
  });
});
