// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ post: vi.fn(async () => ({ count: 1 })) }));
const events = vi.hoisted(() => ({ handler: null as null | ((e: { type: string; state?: string; payload?: unknown }) => void) }));
const unread = vi.hoisted(() => ({ value: { s1: 2 } as Record<string, number> }));

vi.mock('../../api', () => ({ teamApi: api }));
vi.mock('../../events', () => ({ useTeamEvents: (h: typeof events.handler) => { events.handler = h; } }));
vi.mock('../../query/client', async () => {
  const { QueryClient: Client } = await import('@tanstack/react-query');
  return { teamQueryClient: new Client({ defaultOptions: { queries: { retry: false } } }) };
});
vi.mock('../../query/queries', () => ({
  unreadSummaryOptions: () => ({ queryKey: ['unread'], queryFn: async () => unread.value }),
}));

import { useMarkIssueInboxReadWhileViewing } from '../useMarkIssueInboxReadWhileViewing';

let client: QueryClient;
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  unread.value = { s1: 2 };
  api.post.mockClear();
});
afterEach(() => vi.restoreAllMocks());

const hook = (issueId = 'i1', enabled = true) =>
  renderHook(() => useMarkIssueInboxReadWhileViewing('s1', issueId, enabled), {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });

describe('useMarkIssueInboxReadWhileViewing', () => {
  it('reads the issue once on open when the space has unread', async () => {
    hook();
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/issues/i1/inbox/read'));
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('sends nothing when disabled or when the space has no unread', async () => {
    hook('i1', false);
    unread.value = { s1: 0 };
    await act(async () => {});
    expect(api.post).not.toHaveBeenCalled();
  });

  it('reads again when a new unread notification for this issue arrives, but not for other issues', async () => {
    hook();
    await act(async () => {});
    act(() => events.handler?.({ type: 'inbox:new', payload: { item: { issue_id: 'other', read: false } } }));
    expect(api.post).toHaveBeenCalledTimes(1);
    act(() => events.handler?.({ type: 'inbox:new', payload: { item: { issue_id: 'i1', read: false } } }));
    await act(async () => {});
    expect(api.post).toHaveBeenCalledTimes(2);
  });

  it('reads again after the connection comes back', async () => {
    hook();
    await act(async () => {});
    act(() => events.handler?.({ type: 'connection', state: 'closed' }));
    act(() => events.handler?.({ type: 'connection', state: 'open' }));
    await act(async () => {});
    expect(api.post).toHaveBeenCalledTimes(2);
  });
});
