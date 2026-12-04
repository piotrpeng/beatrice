// @vitest-environment jsdom
// 管理员禁用账号后，客户端收到会话失效：弹「登录已过期」并写明原因（账号不可用），确认后回到未登录态（登录页）（对应桌面 D-02）。
// 服务端 token 失效由 lab A-02 覆盖；这里只看客户端收到失效信号后的状态。
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  let expiredListener: ((payload: { message?: string; reason?: string }) => void) | undefined;
  const service = {
    initialize: vi.fn(),
    getLoginState: vi.fn(),
    dispatchLoginAction: vi.fn(),
    logout: vi.fn<() => Promise<void>>(async () => undefined),
    enterLocalMode: vi.fn(),
    exitLocalMode: vi.fn(),
    consumeAccountDeletionRestoredNotice: vi.fn(async () => true),
    onAuthStateChange: vi.fn(() => () => {}),
    dispose: vi.fn(),
  };
  return {
    service,
    reset: vi.fn(),
    confirm: vi.fn(async () => true),
    emitExpired(payload: { message?: string; reason?: string }) {
      expiredListener?.(payload);
    },
    registerExpired(listener: (payload: { message?: string; reason?: string }) => void) {
      expiredListener = listener;
      return () => {
        expiredListener = undefined;
      };
    },
  };
});

vi.mock('@/lib/authService', () => ({ createAuthService: () => mocks.service }));
vi.mock('@/lib/makerChatStore', () => ({
  cancelRemoteOptimisticSendsForDataOwnerBoundary: vi.fn(),
  reconcileSessionsAfterDataOwnerRollback: vi.fn(async () => undefined),
  setCurrentUserName: vi.fn(),
}));
vi.mock('@/lib/sessionsStore', () => ({ sessionsStore: { reset: mocks.reset } }));
vi.mock('@/lib/meService', () => ({ getMe: vi.fn(async () => ({ role: 'user' })) }));
vi.mock('@/features/cc-agent/hooks/useWorkers', () => ({ clearWorkersCache: vi.fn() }));
vi.mock('@/state/modelVisibilityPrefs', () => ({ setModelVisibilityOwner: vi.fn() }));
vi.mock('@/lib/providersSnapshotStore', () => ({ invalidateProvidersSnapshot: vi.fn() }));
vi.mock('@/lib/localCatalogSnapshot', () => ({ preloadLocalCatalogSnapshot: vi.fn(async () => undefined) }));
vi.mock('@/lib/memorySettingsStore', () => ({
  setMemorySettingsOwner: vi.fn(),
  bootstrapMemorySettingsFromMain: vi.fn(async () => undefined),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: mocks.confirm }) }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: vi.fn() },
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn() } }));

import { AuthProvider, useAuth } from '@/contexts/AuthContext';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const user = {
  id: 'account-a', name: 'account-a', avatar: null, email: 'a@example.com', defaultModel: 'model', defaultEffort: 'medium',
  membershipKind: 'personal' as const, membershipRole: 'owner' as const, orgId: null, orgName: null, orgSlug: null, passportId: 'p',
};
const signedIn = {
  user, mode: 'cloud' as const, dataOwnerId: 'account-a', ownerGeneration: 1, canEnterApp: true, isAuthenticated: true,
  isCanary: false, deviceId: 'device', hasAccountDeletionReceipt: false, accountDeletionRestored: false,
};

const wrapper = ({ children }: PropsWithChildren) => <AuthProvider>{children}</AuthProvider>;

beforeEach(() => {
  mocks.reset.mockClear();
  mocks.confirm.mockClear();
  mocks.service.initialize.mockResolvedValue(signedIn);
  (window as unknown as { electronAPI: unknown }).electronAPI = { onAuthSessionExpired: mocks.registerExpired };
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('account disabled by an admin', () => {
  it('客户端收到失效（原因：账号不可用）→ 弹「登录已过期」并写明原因 → 确认后回到未登录态', async () => {
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.user?.id).toBe('account-a'));

    act(() => mocks.emitExpired({ reason: 'account-unavailable' }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'logic.confirm.sessionExpiredTitle',
        description: 'logic.confirm.sessionExpiredReason.account-unavailable',
        confirmText: 'logic.confirm.sessionExpiredConfirm',
        showCancel: false,
      }),
    );

    // 确认之后：会话清空、回到未登录（登录页），不能再进应用
    await waitFor(() => expect(view.result.current.user).toBeNull());
    expect(view.result.current.isAuthenticated).toBe(false);
    expect(view.result.current.canEnterApp).toBe(false);
    expect(view.result.current.mode).toBe('signed-out');
    expect(view.result.current.dataOwnerId).toBeNull();
    expect(mocks.reset).toHaveBeenCalled();
    expect(getDataOwnerGeneration().dataOwnerId).toBeNull();
  });
});
