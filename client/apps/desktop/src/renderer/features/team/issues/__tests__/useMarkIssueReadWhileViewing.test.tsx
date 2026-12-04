// @vitest-environment jsdom
import { renderHook, act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ post: vi.fn(async () => ({ count: 1 })) }));
const events = vi.hoisted(() => ({ handler: null as null | ((e: { type: string; state?: string; payload?: unknown }) => void) }));

vi.mock('../../api', () => ({ teamApi: api }));
vi.mock('../../events', () => ({ useTeamEvents: (h: typeof events.handler) => { events.handler = h; } }));

import { useMarkIssueReadWhileViewing } from '../useMarkIssueReadWhileViewing';

beforeEach(() => {
  api.post.mockClear();
  events.handler = null;
});
afterEach(() => vi.restoreAllMocks());

describe('useMarkIssueReadWhileViewing', () => {
  it('clears the unread mark once on open', async () => {
    renderHook(() => useMarkIssueReadWhileViewing('i1'));
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/issues/i1/unread/read'));
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('clears again when this issue gets a new unread, but ignores its own read event and other issues', async () => {
    renderHook(() => useMarkIssueReadWhileViewing('i1'));
    await act(async () => {});
    act(() => events.handler?.({ type: 'issue_unread:changed', payload: { issue_id: 'other', unread: true } }));
    act(() => events.handler?.({ type: 'issue_unread:changed', payload: { issue_id: 'i1', unread: false } }));
    await act(async () => {});
    expect(api.post).toHaveBeenCalledTimes(1);
    act(() => events.handler?.({ type: 'issue_unread:changed', payload: { issue_id: 'i1', unread: true } }));
    await act(async () => {});
    expect(api.post).toHaveBeenCalledTimes(2);
  });

  it('clears again after the connection comes back', async () => {
    renderHook(() => useMarkIssueReadWhileViewing('i1'));
    await act(async () => {});
    act(() => events.handler?.({ type: 'connection', state: 'closed' }));
    act(() => events.handler?.({ type: 'connection', state: 'open' }));
    await act(async () => {});
    expect(api.post).toHaveBeenCalledTimes(2);
  });
});
