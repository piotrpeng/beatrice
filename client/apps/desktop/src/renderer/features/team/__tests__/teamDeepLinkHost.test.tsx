// @vitest-environment jsdom
/** Team 外壳接深链：Team 目的地就地处理，Solo 目的地交给 MainLayout；冷启动缓存的那条也接。 */
import { act, cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => vi.fn());
const join = vi.hoisted(() => vi.fn(async () => undefined));
/** 当前用户的空间列表（同 TeamLayout 用的 useTeamSpaces）；每条用例自己设 */
const spacesState = vi.hoisted(() => ({ loaded: true, spaces: [{ id: 'tsp_1' }] as Array<{ id: string }> }));
const toastError = vi.hoisted(() => vi.fn());
vi.mock('react-router-dom', async (orig) => ({ ...(await orig<typeof import('react-router-dom')>()), useNavigate: () => nav }));
vi.mock('../spaces/shareLinkJoin', () => ({ useJoinByShareLink: () => join }));
vi.mock('../useTeamSpaces', () => ({
  useTeamSpaces: () => ({ loaded: spacesState.loaded, spaces: spacesState.spaces, unread: {}, refresh: () => {} }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: toastError, success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

import { TeamDeepLinkHost, takeSoloDeepLinkHandoff, type DeepLinkPayload } from '../TeamDeepLinkHost';

let push: (payload: DeepLinkPayload) => void = () => {};
let pending: DeepLinkPayload | null = null;
const unsubscribe = vi.fn();

beforeEach(() => {
  nav.mockReset();
  join.mockReset();
  toastError.mockReset();
  spacesState.loaded = true;
  spacesState.spaces = [{ id: 'tsp_1' }];
  pending = null;
  takeSoloDeepLinkHandoff();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    onDeepLinkNavigate: (cb: (p: DeepLinkPayload) => void) => {
      push = cb;
      return unsubscribe;
    },
    takePendingDeepLink: async () => {
      const p = pending;
      pending = null;
      return p;
    },
  };
});
afterEach(cleanup);

const mount = () => render(<MemoryRouter><TeamDeepLinkHost /></MemoryRouter>);

describe('TeamDeepLinkHost', () => {
  it('opens Team destinations in place and joins share links', () => {
    mount();
    act(() => push({ type: 'team-issue', spaceId: 'tsp_1', issueId: 'tiss_2' }));
    expect(nav).toHaveBeenLastCalledWith('/team/tsp_1/issues/tiss_2');
    act(() => push({ type: 'team-chat', spaceId: 'tsp_1', chatId: 'tch_3', messageClientId: 'team:a b' }));
    expect(nav).toHaveBeenLastCalledWith('/team/tsp_1/chat?session=tch_3&message=team%3Aa%20b');
    act(() => push({ type: 'team-join', code: '0123456789abcdef01234567' }));
    expect(join).toHaveBeenCalledWith('0123456789abcdef01234567');
    expect(takeSoloDeepLinkHandoff()).toBeNull();
  });

  it('hands Solo destinations to MainLayout once, after switching to Solo', () => {
    mount();
    act(() => push({ type: 'session', id: 'sess_1' }));
    expect(nav).toHaveBeenCalledWith('/cc-agent');
    expect(takeSoloDeepLinkHandoff()).toEqual({ type: 'session', id: 'sess_1' });
    expect(takeSoloDeepLinkHandoff()).toBeNull();
  });

  it('takes the link buffered at cold start', async () => {
    pending = { type: 'team-issue', spaceId: 'tsp_1', issueId: 'tiss_9' };
    mount();
    await act(async () => {});
    expect(nav).toHaveBeenCalledWith('/team/tsp_1/issues/tiss_9');
  });

  it('任务深链指向不存在的空间：不导航，提示「任务不存在或已被删除」，留在原页面', () => {
    mount();
    act(() => push({ type: 'team-issue', spaceId: 'tsp_gone', issueId: 'tiss_1' }));
    expect(nav).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith('detail.notFound');
  });

  it('空间列表还没取到：先不判，取到后再决定（在列表里就导航，不在就提示）', () => {
    spacesState.loaded = false;
    const view = mount();
    act(() => push({ type: 'team-issue', spaceId: 'tsp_gone', issueId: 'tiss_1' }));
    expect(nav).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
    spacesState.loaded = true;
    view.rerender(<MemoryRouter><TeamDeepLinkHost /></MemoryRouter>);
    expect(nav).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith('detail.notFound');
  });
});
