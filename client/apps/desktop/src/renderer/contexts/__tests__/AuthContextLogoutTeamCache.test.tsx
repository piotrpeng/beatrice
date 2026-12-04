// @vitest-environment jsdom

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** 登出：Team 的 react-query 缓存属于上一个账号，要清掉（Team 的服务端数据只缓存在这一处）。 */

const mocks = vi.hoisted(() => ({
  service: {
    initialize: vi.fn(async () => ({ isAuthenticated: true, isCanary: false, deviceId: 'd1', user: { id: 'u1', name: 'T' } })),
    onAuthStateChange: vi.fn(() => () => {}),
    dispose: vi.fn(),
    getLoginState: vi.fn(async () => ({ ok: true, state: null })),
    dispatchLoginAction: vi.fn(async () => ({ ok: true, state: null })),
    logout: vi.fn(async () => {}),
  },
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/authService', () => ({ createAuthService: () => mocks.service }));
vi.mock('@/lib/makerChatStore', () => ({
  cancelRemoteOptimisticSendsForDataOwnerBoundary: vi.fn(),
  setCurrentUserName: vi.fn(),
}));
vi.mock('@/lib/sessionsStore', () => ({ sessionsStore: { reset: vi.fn() } }));
vi.mock('@/features/cc-agent/hooks/useWorkers', () => ({ clearWorkersCache: vi.fn() }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn(async () => {}) }) }));

import { teamQueryClient } from '@/features/team/query/client';

import { AuthProvider, useAuth } from '../AuthContext';

let logout: () => Promise<void>;
function Grab() {
  logout = useAuth().logout;
  return null;
}

beforeEach(() => {
  (window as unknown as { electronAPI: unknown }).electronAPI = { onAuthSessionExpired: () => () => {} };
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('AuthContext logout 清 Team 缓存', () => {
  it('react-query 缓存被清掉', async () => {
    render(
      <AuthProvider>
        <Grab />
      </AuthProvider>,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    teamQueryClient.setQueryData(['issues', 'S', 'list'], [{ id: 'i1' }]);
    await act(async () => {
      await logout();
    });
    expect(teamQueryClient.getQueryData(['issues', 'S', 'list'])).toBeUndefined();
  });
});
