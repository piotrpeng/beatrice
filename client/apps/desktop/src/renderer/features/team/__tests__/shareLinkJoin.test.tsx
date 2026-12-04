// @vitest-environment jsdom
/** 打开分享链接：预览 → 确认 → 加入 → 进空间；已是成员直接进；失效报错。 */
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../query/client';
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const confirm = vi.hoisted(() => vi.fn(async () => true));
const nav = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o ? `${k}${JSON.stringify(o)}` : k) }),
}));
vi.mock('react-router-dom', async (orig) => ({ ...(await orig<typeof import('react-router-dom')>()), useNavigate: () => nav }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'awb:bob' }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock('@/lib/toast', () => ({ toast }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));

import { TeamApiError } from '../api';
import { spaceListOptions } from '../query/queries';
import { useJoinByShareLink } from '../spaces/shareLinkJoin';

const CODE = '0123456789abcdef01234567';
const wrapper = ({ children }: { children: ReactNode }) => <MemoryRouter>{children}</MemoryRouter>;

beforeEach(() => {
  teamQueryClient.clear();
  for (const fn of [api.get, api.post, confirm, nav, toast.success, toast.error, toast.info]) fn.mockReset();
  confirm.mockResolvedValue(true);
});
afterEach(cleanup);

describe('useJoinByShareLink', () => {
  it('previews, asks, joins and enters the space', async () => {
    api.get.mockResolvedValue({ space_name: 'Acme', space_icon: '', role: 'admin', creator_name: 'Alice', already_member: false });
    api.post.mockResolvedValue({ member: {}, space: { id: 'tsp_1', name: 'Acme' } });
    const { result } = renderHook(() => useJoinByShareLink(), { wrapper });
    await act(() => result.current(CODE));
    expect(api.get).toHaveBeenCalledWith(`/team/v1/share-links/${CODE}`);
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'shareLinks.joinTitle{"name":"Acme"}' }));
    expect(api.post).toHaveBeenCalledWith('/team/v1/share-links/join', { code: CODE });
    // 先进列表缓存，TeamLayout 才不会把人弹回 Solo
    expect(teamQueryClient.getQueryData(spaceListOptions().queryKey)).toEqual([{ id: 'tsp_1', name: 'Acme' }]);
    expect(nav).toHaveBeenCalledWith('/team/tsp_1/inbox');
  });

  it('enters directly when already a member, and stops when cancelled or invalid', async () => {
    const { result } = renderHook(() => useJoinByShareLink(), { wrapper });
    api.get.mockResolvedValueOnce({ space_name: 'Acme', role: 'member', creator_name: 'A', already_member: true, space_id: 'tsp_1' });
    await act(() => result.current(CODE));
    expect(confirm).not.toHaveBeenCalled();
    expect(nav).toHaveBeenCalledWith('/team/tsp_1/inbox');

    nav.mockReset();
    api.get.mockResolvedValueOnce({ space_name: 'Acme', role: 'member', creator_name: 'A', already_member: false });
    confirm.mockResolvedValueOnce(false);
    await act(() => result.current(CODE));
    expect(api.post).not.toHaveBeenCalled();
    expect(nav).not.toHaveBeenCalled();

    api.get.mockRejectedValueOnce(new TeamApiError('gone', 'team_share_link_invalid', 404));
    await act(() => result.current(CODE));
    expect(toast.error).toHaveBeenCalledWith('errors.team_share_link_invalid{"defaultValue":"gone"}');
  });
});
