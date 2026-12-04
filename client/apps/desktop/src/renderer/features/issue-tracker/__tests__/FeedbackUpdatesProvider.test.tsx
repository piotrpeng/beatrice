// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { FeedbackUpdatesProvider, useFeedbackUpdates } from '../FeedbackUpdatesProvider';

const { get, post, subscribe } = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), subscribe: vi.fn(),
}));
vi.mock('@/../shared/awbProductMode', () => ({ isAwbProductModeEnabled: () => true }));
vi.mock('@/features/team/api', () => ({ teamApi: { get, post } }));
vi.mock('@/hooks/awbUsageEvents', () => ({ subscribeAwbUsageChanges: subscribe }));

afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null);
  vi.resetAllMocks();
});

const wrapper = ({ children }: { children: ReactNode }) => (
  <FeedbackUpdatesProvider enabled>{children}</FeedbackUpdatesProvider>
);

it('loads unread on startup, refetches on invalidation, and marks only the given event IDs', async () => {
  setDataOwnerGeneration('owner');
  const events = [{ id: 'reply', number: 42, kind: 'reply', noteId: 123, occurredAt: '2026-11-19T11:20:10Z' }];
  get.mockResolvedValueOnce({ projectUrl: 'project', events: [] })
    .mockResolvedValueOnce({ projectUrl: 'project', events })
    .mockResolvedValueOnce({ projectUrl: 'project', events: [] });
  post.mockResolvedValue({});
  subscribe.mockReturnValue(() => {});
  const result = renderHook(useFeedbackUpdates, { wrapper }).result;
  await waitFor(() => expect(result.current.projectUrl).toBe('project'));
  expect(result.current.events).toEqual([]);
  await act(async () => subscribe.mock.calls[0][1]());
  expect(result.current.events).toEqual(events);

  await act(async () => result.current.markRead(['reply']));
  expect(post).toHaveBeenCalledWith('/team/v1/feedback-updates/read', { ids: ['reply'] });
  expect(result.current.events).toEqual([]);
});

it('discards an unread response when the active account changes', async () => {
  setDataOwnerGeneration('account-a');
  let settle!: (value: unknown) => void;
  get.mockImplementation(() => new Promise((resolve) => { settle = resolve; }));
  subscribe.mockReturnValue(() => {});
  const result = renderHook(useFeedbackUpdates, { wrapper }).result;
  const owner = getDataOwnerGeneration();
  setDataOwnerGeneration('account-b', owner.generation + 1);
  await act(async () => settle({ projectUrl: 'previous account', events: [] }));
  expect(result.current.projectUrl).toBe('');
});
