// @vitest-environment jsdom
// Modified by the Kwork project.

import { act, render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  dataOwnerId: 'local-v1' as string | null,
  listAllPrRefs: vi.fn(),
  onPrRefsChanged: vi.fn(() => () => undefined),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ dataOwnerId: mocks.dataOwnerId }),
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn: vi.fn() }),
}));

import { PrRefsProvider, usePrActions, usePrRefsForSession } from '../PrRefsContext';

function RefCount() {
  return <div>{usePrRefsForSession('session-local').length}</div>;
}

describe('PrRefsProvider local owner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.dataOwnerId = 'local-v1';
    mocks.listAllPrRefs.mockResolvedValue([
      {
        id: 'ref-1',
        sessionId: 'session-local',
        owner: 'makecindy',
        repo: 'cindy',
        prNumber: 445,
        url: 'https://github.com/makecindy/cindy/pull/445',
        firstSeenAt: 1,
        lastSeenAt: 2,
      },
    ]);
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      gitContext: {
        listAllPrRefs: mocks.listAllPrRefs,
        onPrRefsChanged: mocks.onPrRefsChanged,
        listPrRefs: vi.fn(),
        getPrStatuses: vi.fn(),
      },
    };
  });

  it('loads PR refs for the account-free local data owner', async () => {
    render(
      <PrRefsProvider>
        <RefCount />
      </PrRefsProvider>,
    );

    expect(await screen.findByText('1')).toBeTruthy();
    expect(mocks.listAllPrRefs).toHaveBeenCalledOnce();
    expect(mocks.onPrRefsChanged).toHaveBeenCalledOnce();
  });
});

it('keeps stale local refs after a failed push refresh and re-reads them on the next focus refresh', async () => {
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  mocks.dataOwnerId = 'local-refresh-owner';
  const ref = (n: number) => ({
    id: `local-pr-${n}`,
    sessionId: 'session-local',
    owner: 'a',
    repo: 'b',
    prNumber: n,
    url: `https://github.com/a/b/pull/${n}`,
    firstSeenAt: 1,
    lastSeenAt: n,
  });
  let changed!: (data: { sessionId: string }) => void;
  let failed = false;
  const listPrRefs = vi.fn(async () => {
    if (failed) throw new Error('IPC unavailable');
    return [ref(2), ref(1)];
  });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    gitContext: {
      listAllPrRefs: vi.fn(async () => [ref(1)]),
      listPrRefs,
      getPrStatuses: vi.fn(async () => []),
      onPrRefsChanged: (callback: typeof changed) => {
        changed = callback;
        return () => undefined;
      },
    },
  };
  function Probe() {
    const { registerPrConsumer } = usePrActions();
    useEffect(() => registerPrConsumer('session-local'), [registerPrConsumer]);
    return <span>refs:{usePrRefsForSession('session-local').length}</span>;
  }
  const { unmount } = render(
    <PrRefsProvider>
      <Probe />
    </PrRefsProvider>,
  );
  await screen.findByText('refs:1');
  failed = true;
  await act(async () => changed({ sessionId: 'session-local' }));
  expect(screen.getByText('refs:1')).toBeTruthy();
  failed = false;
  await act(async () => window.dispatchEvent(new Event('focus')));
  expect(screen.getByText('refs:2')).toBeTruthy();
  unmount();
  focus.mockRestore();
});
