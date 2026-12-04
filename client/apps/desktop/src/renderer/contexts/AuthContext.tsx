// Modified by the Kwork project.
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';

import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { clearWorkersCache } from '@/features/cc-agent/hooks/useWorkers';
import { commentDrafts, setCommentDraftOwner } from '@/features/team/comments/drafts';
import { issueDrafts } from '@/features/team/issues/draftStore';
import { resetTeamMe } from '@/features/team/useTeamMe';
import { teamQueryClient } from '@/features/team/query/client';
import { setSelectedMachineOwner } from '@/features/device-link/selectedMachineStore';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import {
  createAuthService,
  type AuthService,
  type AuthState,
  type AuthFlowState,
  type DesktopLoginAction,
  type DesktopLoginActionResult,
  type User,
} from '@/lib/authService';
import {
  cancelRemoteOptimisticSendsForDataOwnerBoundary,
  reconcileSessionsAfterDataOwnerRollback,
  setCurrentUserName,
} from '@/lib/makerChatStore';
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { migrateLegacyAwbRendererPreferences } from '@/lib/legacyAwbPreferences';
import { setUserPromptOwner } from '@/lib/userPromptStore';
import { bootstrapMemorySettingsFromMain, setMemorySettingsOwner } from '@/lib/memorySettingsStore';
import {
  refreshChatEmbeddingFromMain,
  setChatEmbeddingSettingsOwner,
} from '@/lib/chatEmbeddingStore';
import { sessionsStore } from '@/lib/sessionsStore';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { isGhostPanelWindow } from '@/lib/ghostPanelWindow';
import { setModelEnginePrefsOwner } from '@/state/modelEnginePrefs';
import { setModelFavoritesOwner } from '@/state/modelFavorites';
import { setFavoriteAnchorMemoryOwner } from '@/state/favoriteAnchorMemory';
import { setNewMakerDraftOwner } from '@/state/newMakerDraft';
import { setModelVisibilityOwner } from '@/state/modelVisibilityPrefs';
import { setComposerDraftOwner } from '@/lib/composerDraftStore';
import { setPendingHandoffOwner } from '@/state/pendingFirstMessage';
import { invalidateProvidersSnapshot } from '@/lib/providersSnapshotStore';
import { preloadLocalCatalogSnapshot } from '@/lib/localCatalogSnapshot';
import { resetKnownAwbProjects } from '@/hooks/useKnownAwbProjects';
import { recentWorkdirsStore } from '@/lib/recentWorkdirsStore';
import { remoteSshHostsStore } from '@/lib/remoteSshHostsStore';
import { getDataOwnerGeneration, setDataOwnerGeneration } from './dataOwnerGeneration';

/**
 * 登录态上下文：user / isAuthenticated / isCanary / deviceId 全部来自 main 的
 * authManager 推送（auth:state-change）与 initialize() 返回值。
 *
 * 注意：本项目的 `AuthProvider` 在 `App.tsx` 中位于 `RouterProvider` **之外**，
 * 因此此处不能用 `useNavigate()`——需要路由分发的逻辑（localDb 就绪门）下沉到
 * 路由层的 `<LocalDbGate />` 包装组件。
 */
export interface AuthContextValue {
  user: User | null;
  mode: 'signed-out' | 'local' | 'cloud';
  dataOwnerId: string | null;
  /** Failed auth boundaries remount owner-scoped routes so stale generations can rehydrate. */
  dataOwnerRecoveryEpoch: number;
  canEnterApp: boolean;
  isAuthenticated: boolean;
  /** 当前账号是否加入 Canary 发布通道。 */
  isCanary: boolean;
  isInitializing: boolean;
  /** SkillHub 跨设备识别：本机 deviceId（machineIdSync），登录前后都有值；初始化前为 null */
  deviceId: string | null;
  /** Renderer-safe login screen state; auth tickets remain in main. */
  loginState: AuthFlowState | null;
  loadLoginState: () => Promise<DesktopLoginActionResult>;
  dispatchLoginAction: (action: DesktopLoginAction) => Promise<DesktopLoginActionResult>;
  logout: () => Promise<void>;
  enterLocalMode: () => Promise<void>;
  exitLocalMode: () => Promise<void>;
  hasAccountDeletionReceipt: boolean;
  accountDeletionRestored: boolean;
  /** 持久凭证库(safeStorage)连续多个刷新周期不可用(#1687);全局警示条据此显隐。 */
  credentialStoreUnavailable: boolean;
  getAccountDeletionAvailability: ReturnType<
    typeof createAuthService
  >['getAccountDeletionAvailability'];
  requestAccountDeletionChallenge: ReturnType<
    typeof createAuthService
  >['requestAccountDeletionChallenge'];
  confirmAccountDeletion: ReturnType<typeof createAuthService>['confirmAccountDeletion'];
  getAccountDeletionStatus: ReturnType<typeof createAuthService>['getAccountDeletionStatus'];
  clearAccountDeletionReceipt: ReturnType<typeof createAuthService>['clearAccountDeletionReceipt'];
  consumeAccountDeletionRestoredNotice: ReturnType<
    typeof createAuthService
  >['consumeAccountDeletionRestoredNotice'];
}

const AuthContext = createContext<AuthContextValue | null>(null);

const log = createLogger('AuthContext');

function publishDataOwnerGeneration(
  dataOwnerId: string | null,
  ownerGeneration?: number,
  options?: { finalizeSessions?: boolean },
): void {
  const previousOwnerId = getDataOwnerGeneration().dataOwnerId;
  const ownerChanged = previousOwnerId !== dataOwnerId;
  // The pre-commit fence may already publish null. A committed owner change
  // must still close sessions even when that published owner stays null.
  if (ownerChanged || options?.finalizeSessions === true) {
    if (options) cancelRemoteOptimisticSendsForDataOwnerBoundary(options);
    else cancelRemoteOptimisticSendsForDataOwnerBoundary();
  }
  setDataOwnerGeneration(dataOwnerId, ownerGeneration);
  setSelectedMachineOwner(dataOwnerId);
  if (ownerChanged) {
    resetKnownAwbProjects();
    recentWorkdirsStore.reset();
    remoteSshHostsStore.reset();
    invalidateProvidersSnapshot();
  }
}

/** Discard Team data and drafts when the committed account changes. */
function clearTeamCaches() {
  teamQueryClient.clear();
  resetTeamMe();
  issueDrafts.clearAll();
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [mode, setMode] = useState<'signed-out' | 'local' | 'cloud'>('signed-out');
  const [dataOwnerId, setDataOwnerId] = useState<string | null>(null);
  const [dataOwnerRecoveryEpoch, setDataOwnerRecoveryEpoch] = useState(0);
  const [canEnterApp, setCanEnterApp] = useState(false);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [isCanary, setIsCanary] = useState(false);
  const [isInitializing, setIsInitializing] = useState(true);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [hasAccountDeletionReceipt, setHasAccountDeletionReceipt] = useState(false);
  const [accountDeletionRestored, setAccountDeletionRestored] = useState(false);
  const [credentialStoreUnavailable, setCredentialStoreUnavailable] = useState(false);
  const [loginState, setLoginState] = useState<AuthFlowState | null>(null);
  const { confirm } = useConfirmDialog();
  const { t } = useTranslation();

  const authServiceRef = useRef<AuthService | null>(null);
  if (authServiceRef.current === null) {
    authServiceRef.current = createAuthService();
  }

  const activeUserIdRef = useRef<string | null>(null);
  const activeDataOwnerIdRef = useRef<string | null>(null);
  const activeDataOwnerGenerationRef = useRef(0);
  const authStateVersionRef = useRef(0);
  const hasAppliedAuthStateRef = useRef(false);
  // Main broadcasts pending projections to every renderer. Keep this marker
  // tied to the authoritative owner snapshots rather than local IPC promises:
  // another window may have started a second boundary before this renderer's
  // first operation settles.
  const pendingOwnerProjectionRef = useRef(false);

  // Auth mutations invalidate owner-bound in-flight reads before crossing IPC. If Main rejects
  // the transition, restore the single authoritative owner ref (which successful siblings and
  // newer pushes both update), then rebuild the cache because React state may never have changed.
  const runDataOwnerBoundary = useCallback(async <T,>(operation: () => Promise<T>): Promise<T> => {
    // Invalidate old-owner ingress before crossing IPC, but defer stopping the
    // cached turn until the new owner has committed. On failure, reconcile
    // against Main: an early rejection keeps the runtime, a late one may not.
    publishDataOwnerGeneration(null, undefined, { finalizeSessions: false });
    try {
      const result = await operation();
      return result;
    } catch (error) {
      // Restore the exact main-owned generation. Recomputing it locally would
      // make every stamped push from the still-active owner look stale after a
      // rejected auth transition.
      publishDataOwnerGeneration(
        activeDataOwnerIdRef.current,
        activeDataOwnerGenerationRef.current,
        { finalizeSessions: false },
      );
      if (pendingOwnerProjectionRef.current) {
        void reconcileSessionsAfterDataOwnerRollback();
      }
      setDataOwnerRecoveryEpoch((epoch) => epoch + 1);
      void preloadLocalCatalogSnapshot();
      throw error;
    }
  }, []);

  /**
   * 身份即 auth-server membership(产品 role 水合已随 /api/me 退役,2026-07)。
   * 这里只负责账号切换时清 renderer 会话快照,防旧账号的在途响应/挂载态泄漏。
   */
  const applyIncomingUser = useCallback((incoming: User) => {
    if (activeUserIdRef.current !== incoming.id) {
      sessionsStore.reset();
    }
    activeUserIdRef.current = incoming.id;
    setUser(incoming);
  }, []);

  const applyIncomingState = useCallback(
    (state: AuthState) => {
      // Main briefly projects signed-out while an owner transition is pending.
      // It keeps the old owner generation, so retain the authoritative owner
      // refs until the commit or rollback arrives; otherwise the rollback is
      // mistaken for a new owner and finalizes the task that should resume.
      const rendererOwnerGeneration = getDataOwnerGeneration();
      const signedOutProjection =
        state.dataOwnerId === null
        && state.mode === 'signed-out'
        && !state.canEnterApp;
      const initialBoundaryPendingProjection =
        !hasAppliedAuthStateRef.current
        && activeDataOwnerIdRef.current === null
        && signedOutProjection
        && (
          state.ownerBoundaryPending === true
          ||
          (rendererOwnerGeneration.dataOwnerId !== null
            && state.ownerGeneration === rendererOwnerGeneration.generation)
          // A newly opened renderer has no synchronous owner stamp. Main's
          // pending projection keeps the outgoing owner's generation, so a
          // positive generation above the fresh renderer's zero baseline is
          // the only boundary evidence available before the rollback push.
          || (rendererOwnerGeneration.dataOwnerId === null
            && rendererOwnerGeneration.generation === 0
            && state.ownerGeneration > rendererOwnerGeneration.generation)
        );
      const pendingSignedOutProjection =
        signedOutProjection
        && (
          (activeDataOwnerIdRef.current !== null
            && state.ownerGeneration === activeDataOwnerGenerationRef.current)
          || initialBoundaryPendingProjection
        );
      if (initialBoundaryPendingProjection && pendingSignedOutProjection) {
        // A newly mounted renderer may receive the transient signed-out
        // projection before it has hydrated its refs. Seed the known owner
        // and generation (or just the generation for a fresh renderer) so the
        // following rollback cannot finalize the running task.
        if (rendererOwnerGeneration.dataOwnerId !== null) {
          activeDataOwnerIdRef.current = rendererOwnerGeneration.dataOwnerId;
        }
        activeDataOwnerGenerationRef.current = state.ownerGeneration;
      }
      const initialOwnerHydration =
        !hasAppliedAuthStateRef.current
        && !pendingSignedOutProjection
        && !pendingOwnerProjectionRef.current;
      const unknownOwnerRollbackProjection =
        pendingOwnerProjectionRef.current
        && !pendingSignedOutProjection
        && activeDataOwnerIdRef.current === null
        && state.dataOwnerId !== null
        && state.ownerGeneration === activeDataOwnerGenerationRef.current;
      const ownerChanged =
        !pendingSignedOutProjection
        && !unknownOwnerRollbackProjection
        && activeDataOwnerIdRef.current !== state.dataOwnerId;
      const ownerRollbackProjection =
        pendingOwnerProjectionRef.current
        && !pendingSignedOutProjection
        && (
          unknownOwnerRollbackProjection
          || (activeDataOwnerIdRef.current !== null && !ownerChanged)
        );
      // A fresh renderer starts with a null owner. When it observes the
      // transient signed-out projection first, the successful null-owner
      // commit keeps the same owner id but advances the generation. Treat
      // that generation advance as the boundary commit so the renderer still
      // finalizes the outgoing session cache and rehydrates owner-scoped data.
      const committedNullOwnerProjection =
        pendingOwnerProjectionRef.current
        && !pendingSignedOutProjection
        && state.dataOwnerId === null
        && state.ownerGeneration !== activeDataOwnerGenerationRef.current;
      const ownerBoundaryCommitted = ownerChanged || committedNullOwnerProjection;
      if (pendingSignedOutProjection) pendingOwnerProjectionRef.current = true;
      // A same-owner push can arrive while an auth boundary is still waiting
      // for IPC. The pre-commit fence temporarily publishes null, so letting
      // that push use the default finalizer would stop the current owner's
      // task even when the boundary later rejects. Only a committed owner
      // change may finalize the previous owner's sessions.
      publishDataOwnerGeneration(
        state.dataOwnerId,
        state.ownerGeneration,
        { finalizeSessions: ownerBoundaryCommitted && !initialOwnerHydration },
      );
      if (ownerBoundaryCommitted) {
        pendingOwnerProjectionRef.current = false;
        sessionsStore.reset();
        clearWorkersCache();
        clearTeamCaches();
        setCommentDraftOwner(state.dataOwnerId);
      }
      // Any renderer may receive the rollback projection before the initiating
      // IPC promise rejects. Reconcile without consuming the operation marker;
      // listActive keeps a still-running old-owner turn resumable.
      if (ownerRollbackProjection) void reconcileSessionsAfterDataOwnerRollback();
      if (!pendingSignedOutProjection) {
        activeDataOwnerIdRef.current = state.dataOwnerId;
        activeDataOwnerGenerationRef.current = state.ownerGeneration;
        hasAppliedAuthStateRef.current = true;
      }
      if (state.dataOwnerId && state.restoreLegacyAwbPreferences) {
        migrateLegacyAwbRendererPreferences(state.dataOwnerId);
      }
      setNewMakerDraftOwner(state.dataOwnerId);
      // 统一模型选择器的两根新轴与 newMakerDraft 同待遇:同一处、同一个 dataOwnerId、
      // 登出时同样传 null(state.dataOwnerId 在 signed-out 快照里就是 null,分区键退回
      // 无后缀的默认槽)。漏接 = 多账号串号(providerModelMemory 的旧教训)。
      setModelEnginePrefsOwner(state.dataOwnerId);
      setModelFavoritesOwner(state.dataOwnerId);
      // 收藏**锚点**记忆(面板上哪一行打勾)与收藏本体同分区:漏接同样是多账号串号。
      setFavoriteAnchorMemoryOwner(state.dataOwnerId);
      setComposerDraftOwner(state.dataOwnerId);
      setPendingHandoffOwner(state.dataOwnerId);
      setUserPromptOwner(state.dataOwnerId);
      // AWB 下 membershipKind 恒为 personal，默认值只取决于是否有稳定 data owner（operator）。
      const chatEmbeddingOwnerChanged = setChatEmbeddingSettingsOwner(
        state.dataOwnerId,
        state.ownerGeneration,
        state.mode === 'cloud' && state.isAuthenticated && state.dataOwnerId !== null,
      );
      if (chatEmbeddingOwnerChanged) void refreshChatEmbeddingFromMain();
      setModelVisibilityOwner(state.dataOwnerId, state.ownerGeneration, state.mode);
      if (ownerBoundaryCommitted || ownerRollbackProjection) {
        setMemorySettingsOwner(state.dataOwnerId);
        void bootstrapMemorySettingsFromMain();
      }
      setMode(state.mode);
      setDataOwnerId(state.dataOwnerId);
      setCanEnterApp(state.canEnterApp);
      setIsAuthenticated(state.isAuthenticated);
      setIsCanary(state.isCanary);
      setDeviceId(state.deviceId);
      setHasAccountDeletionReceipt(state.hasAccountDeletionReceipt);
      setAccountDeletionRestored(state.accountDeletionRestored);
      setCredentialStoreUnavailable(state.credentialStoreUnavailable);
      if (state.user) {
        setLoginState(null);
        if (ownerChanged) {
          activeUserIdRef.current = state.user.id;
          setUser(state.user);
        } else {
          applyIncomingUser(state.user);
        }
      } else {
        if (!pendingSignedOutProjection) activeUserIdRef.current = null;
        setUser(null);
        // Both signed-out and local sessions have no Cindy user. Clear any
        // in-progress SSO/OTP step so returning to /login always starts fresh.
        setLoginState(null);
      }
    },
    [applyIncomingUser],
  );
  useEffect(() => {
    const service = authServiceRef.current!;
    const initializeVersion = authStateVersionRef.current;

    const unsubscribe = service.onAuthStateChange((state: AuthState) => {
      authStateVersionRef.current += 1;
      applyIncomingState(state);
      setHasAccountDeletionReceipt(state.hasAccountDeletionReceipt);
      setAccountDeletionRestored(state.accountDeletionRestored);
    });

    void service
      .initialize()
      .then(async (state) => {
        // A pushed auth event is newer than this initialize response.
        if (authStateVersionRef.current !== initializeVersion) return;
        applyIncomingState(state);
        setHasAccountDeletionReceipt(state.hasAccountDeletionReceipt);
        setAccountDeletionRestored(state.accountDeletionRestored);
      })
      .catch((error: unknown) => {
        // 初始化异常归一未登录(implementation-plan Step 3b v6.3):此前该链仅
        // then/finally,真实 reject 会产生 unhandled rejection 且 auth 快照悬空。
        // 统一 logger 记录 + 清为 unauthenticated snapshot,不新增视觉分支
        // (handoff 走正常 unauthenticated 冷启动)。
        log.error('auth initialize failed, fall back to unauthenticated', error);
        // 推送事件比本次 initialize 响应新时不覆盖(与 then 分支同守卫)。
        if (authStateVersionRef.current !== initializeVersion) return;
        setIsAuthenticated(false);
        setIsCanary(false);
        setCanEnterApp(false);
        setMode('signed-out');
        setDataOwnerId(null);
        publishDataOwnerGeneration(null);
        activeDataOwnerIdRef.current = null;
        activeUserIdRef.current = null;
        setLoginState(null);
        clearWorkersCache();
        setUser(null);
        setCredentialStoreUnavailable(false);
      })
      .finally(() => setIsInitializing(false));

    return () => {
      unsubscribe();
      service.dispose();
    };
  }, [applyIncomingState]);

  useEffect(() => {
    if (!isAuthenticated || !accountDeletionRestored) return;
    setAccountDeletionRestored(false);
    if (isSecondaryWindow() || isSidebarWindow() || isGhostPanelWindow()) return;
    let disposed = false;
    void authServiceRef
      .current!.consumeAccountDeletionRestoredNotice()
      .then((shouldShow) => {
        if (!disposed && shouldShow) {
          toast.success(t('accountDeletion.restoredNotice'), { duration: 5000 });
        }
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
    };
  }, [accountDeletionRestored, isAuthenticated, t]);

  useEffect(() => {
    let handling = false;
    return window.electronAPI.onAuthSessionExpired((payload) => {
      if (handling) return;
      handling = true;
      // Invalidate in-flight remote sends before the confirmation dialog resolves.
      publishDataOwnerGeneration(null);
      // main 只给客户端内部分类(不透传服务端原文),按 reason 选本地化文案,
      // 让用户区分「被顶下线 / 凭证被外部实例清除 / 自然过期 / 账号不可用」。
      const descriptionKey =
        payload.reason && payload.reason !== 'unknown' && payload.reason !== 'expired'
          ? `logic.confirm.sessionExpiredReason.${payload.reason}`
          : 'logic.confirm.sessionExpiredDescription';
      void confirm({
        title: t('logic.confirm.sessionExpiredTitle'),
        description: payload.message || t(descriptionKey),
        confirmText: t('logic.confirm.sessionExpiredConfirm'),
        showCancel: false,
        blocking: true,
      }).then(() => {
        activeUserIdRef.current = null;
        sessionsStore.reset();
        clearWorkersCache();
        clearTeamCaches();
        setCommentDraftOwner(null);
        setUser(null);
        setMode('signed-out');
        setDataOwnerId(null);
        activeDataOwnerIdRef.current = null;
        setCanEnterApp(false);
        setIsAuthenticated(false);
        setIsCanary(false);
        setLoginState(null);
        setCredentialStoreUnavailable(false);
        handling = false;
      });
    });
  }, [confirm, t]);

  const loadLoginState = useCallback(async (): Promise<DesktopLoginActionResult> => {
    const result = await authServiceRef.current!.getLoginState();
    setLoginState(result.state);
    return result;
  }, []);

  const dispatchLoginAction = useCallback(
    async (action: DesktopLoginAction): Promise<DesktopLoginActionResult> => {
      // Main keeps the browser request open until its loopback callback arrives,
      // so project the waiting screen immediately to expose the cancel action.
      if (action.type === 'start-browser') {
        setLoginState({ step: 'browser-redirect', label: action.label });
      }
      const result = await authServiceRef.current!.dispatchLoginAction(action);
      setLoginState(result.state);
      return result;
    },
    [],
  );

  const logout = useCallback(async () => {
    await runDataOwnerBoundary(() => authServiceRef.current!.logout());
    if (getDataOwnerGeneration().dataOwnerId) return;
    sessionsStore.reset();
    clearWorkersCache();
    clearTeamCaches();
  }, [runDataOwnerBoundary]);

  const enterLocalMode = useCallback(async () => {
    const state = await runDataOwnerBoundary(() => authServiceRef.current!.enterLocalMode());
    applyIncomingState(state);
  }, [applyIncomingState, runDataOwnerBoundary]);

  const exitLocalMode = useCallback(async () => {
    const state = await runDataOwnerBoundary(() => authServiceRef.current!.exitLocalMode());
    applyIncomingState(state);
  }, [applyIncomingState, runDataOwnerBoundary]);

  const getAccountDeletionAvailability = useCallback(
    () => authServiceRef.current!.getAccountDeletionAvailability(),
    [],
  );

  const requestAccountDeletionChallenge = useCallback(async () => {
    const result = await authServiceRef.current!.requestAccountDeletionChallenge();
    if (result.success) setHasAccountDeletionReceipt(true);
    return result;
  }, []);

  const confirmAccountDeletion = useCallback(
    (input: { challengeId: string; code: string }) =>
      authServiceRef.current!.confirmAccountDeletion(input),
    [],
  );

  const getAccountDeletionStatus = useCallback(
    () => authServiceRef.current!.getAccountDeletionStatus(),
    [],
  );

  const clearAccountDeletionReceipt = useCallback(async () => {
    await authServiceRef.current!.clearAccountDeletionReceipt();
    setHasAccountDeletionReceipt(false);
  }, []);

  const consumeAccountDeletionRestoredNotice = useCallback(
    () => authServiceRef.current!.consumeAccountDeletionRestoredNotice(),
    [],
  );

  // 同步用户名到 makerChatStore 模块级 cache — dispatchToSdk 把它透传给 maker.send
  // 让 turn-start status 文案带 "<userName> Just Wait ..." (登出 / 切账号自动清空)。
  useEffect(() => {
    setCurrentUserName(user?.name);
  }, [user?.name]);

  const value = useMemo(
    () => ({
      user,
      mode,
      dataOwnerId,
      dataOwnerRecoveryEpoch,
      canEnterApp,
      isAuthenticated,
      isCanary,
      isInitializing,
      deviceId,
      loginState,
      loadLoginState,
      dispatchLoginAction,
      logout,
      enterLocalMode,
      exitLocalMode,
      hasAccountDeletionReceipt,
      accountDeletionRestored,
      credentialStoreUnavailable,
      getAccountDeletionAvailability,
      requestAccountDeletionChallenge,
      confirmAccountDeletion,
      getAccountDeletionStatus,
      clearAccountDeletionReceipt,
      consumeAccountDeletionRestoredNotice,
    }),
    [
      user,
      mode,
      dataOwnerId,
      dataOwnerRecoveryEpoch,
      canEnterApp,
      isAuthenticated,
      isCanary,
      isInitializing,
      deviceId,
      loginState,
      loadLoginState,
      dispatchLoginAction,
      logout,
      enterLocalMode,
      exitLocalMode,
      hasAccountDeletionReceipt,
      accountDeletionRestored,
      credentialStoreUnavailable,
      getAccountDeletionAvailability,
      requestAccountDeletionChallenge,
      confirmAccountDeletion,
      getAccountDeletionStatus,
      clearAccountDeletionReceipt,
      consumeAccountDeletionRestoredNotice,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within AuthProvider');
  }
  return context;
}
