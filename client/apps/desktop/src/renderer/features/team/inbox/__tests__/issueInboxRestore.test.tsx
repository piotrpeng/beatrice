// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(async (_path: string) => ({})) }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: api }));
vi.mock('@/lib/toast', () => ({ toast }));
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (k: string) => k }),
}));
vi.mock('../../nav', () => ({ useTeamSpaceId: () => 's1' }));
vi.mock('../../spaces/useSpace', () => ({ useSpace: () => ({ members: [], myId: 'u-alice' }) }));
vi.mock('../../avatar/ActorAvatar', () => ({ ActorAvatar: () => null, useActorFace: () => ({ name: '', avatar: '' }) }));
vi.mock('../../query/client', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  return { teamQueryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }) };
});

import { IssueInboxRestoreButton } from '../IssueInboxRestoreButton';
import { SubscribeButton } from '../SubscribeButton';


afterEach(() => {
  cleanup();
  api.get.mockReset();
  api.post.mockClear();
});

describe('IssueInboxRestoreButton', () => {
  it('shows when the issue has an archived notification and unarchives it', async () => {
    api.get.mockResolvedValue({ items: [{ id: 'n1', archived: true, issue_id: 'i1' }], next_cursor: null, has_more: false });
    render(<IssueInboxRestoreButton spaceId="s1" issueId="i1" />);
    const button = await screen.findByRole('button', { name: 'detail.restoreToInbox' });
    expect(api.get).toHaveBeenCalledWith('/team/v1/spaces/s1/inbox/archived/page?group_id=i1');
    fireEvent.click(button);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/inbox/n1/unarchive'));
    expect(toast.success).toHaveBeenCalledWith('detail.restoredToInbox');
  });

  it('点了恢复以后，按钮马上消失（收件箱里已经没有这条归档）', async () => {
    api.get
      .mockResolvedValueOnce({ items: [{ id: 'n3', archived: true, issue_id: 'i3' }], next_cursor: null, has_more: false })
      .mockResolvedValue({ items: [], next_cursor: null, has_more: false });
    render(<IssueInboxRestoreButton spaceId="s1" issueId="i3" />);
    fireEvent.click(await screen.findByRole('button', { name: 'detail.restoreToInbox' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/inbox/n3/unarchive'));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'detail.restoreToInbox' })).toBeNull());
  });

  it('stays hidden when nothing of this issue is archived', async () => {
    api.get.mockResolvedValue({ items: [], next_cursor: null, has_more: false });
    render(<IssueInboxRestoreButton spaceId="s1" issueId="i2" />);
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'detail.restoreToInbox' })).toBeNull();
  });
});

describe('SubscribeButton 取消订阅', () => {
  it('取消订阅马上变成「订阅」，再点又变回去，服务端订阅者跟着变', async () => {
    let subs = [{ issue_id: 'i-sub', user_id: 'u-alice', user_type: 'member', name: 'Alice', reason: 'creator', created_at: '' }];
    api.get.mockImplementation(async (path: string) => {
      if (path.endsWith('/subscribers')) return subs;
      if (path.endsWith('/children')) return { issues: [] };
      if (path.includes('/employees')) return [];
      throw new Error(`unexpected ${path}`);
    });
    api.post.mockImplementation(async (path: string) => {
      if (path.endsWith('/unsubscribe')) subs = [];
      if (path.endsWith('/subscribe')) subs = [{ issue_id: 'i-sub', user_id: 'u-alice', user_type: 'member', name: 'Alice', reason: 'manual', created_at: '' }];
      return {};
    });
    render(<MemoryRouter><SubscribeButton issueId="i-sub" /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'subscribe.unsubscribe' }));
    expect(await screen.findByRole('button', { name: 'subscribe.subscribe' })).toBeTruthy();
    await waitFor(() => expect(subs).toEqual([]));
    fireEvent.click(screen.getByRole('button', { name: 'subscribe.subscribe' }));
    expect(await screen.findByRole('button', { name: 'subscribe.unsubscribe' })).toBeTruthy();
    await waitFor(() => expect(subs.some((x) => x.user_id === 'u-alice')).toBe(true));
  });
});
