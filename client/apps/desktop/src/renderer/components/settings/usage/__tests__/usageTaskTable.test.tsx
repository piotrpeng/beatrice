// @vitest-environment jsdom
// Modified by the Kwork project.
import React from 'react';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UsageHistoryTask } from '@/hooks/useUsageHistory';
import { UsageTaskTable } from '../UsageTaskTable';

const state = vi.hoisted(() => ({
  navigate: vi.fn(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => state.navigate,
}));
vi.mock('@/lib/orcaSessionIdentity', () => ({
  resolveSessionRoute: async (id: string) => `/cc-agent/${id}`,
}));
afterEach(() => {
  cleanup();
  state.navigate.mockReset();
});

function task(deviceId: string, sessionId: string, title = sessionId): UsageHistoryTask {
  return {
    taskKey: `${deviceId}:${sessionId}`,
    deviceId,
    sessionId,
    title,
    model: 'gpt-5.5',
    provider: null,
    contextTokens: 0,
    contextWindow: 0,
    lastActiveAt: 1,
  };
}

describe('UsageTaskTable navigation', () => {
  it('opens tasks found on this computer and leaves server-only tasks inert', async () => {
    const rows = [
      { ...task('local', 'mine', 'Mine'), tokens: 3 },
      { ...task('server', 'sess_other', 'Elsewhere'), tokens: 1 },
    ];
    const view = render(
      <MemoryRouter>
        <UsageTaskTable rows={rows} rangeLabel="30d" />
      </MemoryRouter>,
    );
    fireEvent.click(view.getByRole('link', { name: 'Mine' }));
    await waitFor(() => expect(state.navigate).toHaveBeenLastCalledWith('/cc-agent/mine'));

    expect(view.queryByRole('link', { name: 'Elsewhere' })).toBeNull();
    fireEvent.click(view.container.querySelector('tr[data-task-key="server:sess_other"]')!);
    expect(state.navigate).toHaveBeenCalledTimes(1);
  });
});
