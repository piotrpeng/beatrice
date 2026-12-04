// Modified by the Kwork project.
import { useCallback, useEffect, useRef, useState } from 'react';

import { useAuth } from '@/contexts/AuthContext';
import type { DesktopLoginAction } from '@/lib/authService';

interface UseLoginReturn {
  isLoading: boolean;
  errorCode: string | null;
  loginState: ReturnType<typeof useAuth>['loginState'];
  hasAccountDeletionReceipt: boolean;
  getAccountDeletionStatus: ReturnType<typeof useAuth>['getAccountDeletionStatus'];
  clearAccountDeletionReceipt: ReturnType<typeof useAuth>['clearAccountDeletionReceipt'];
  dispatch: (action: DesktopLoginAction) => Promise<boolean>;
  clearError: () => void;
}

interface UseLoginOptions {
  /** 产品模式：跳过 Cindy 云账号发现（loginState 保持 null，登录页走 AWB 面板）。 */
  skipDiscovery?: boolean;
}

/** Coordinates presentation state while all credentials and tickets stay in main. */
export function useLogin(options?: UseLoginOptions): UseLoginReturn {
  const {
    loginState,
    loadLoginState,
    dispatchLoginAction,
    hasAccountDeletionReceipt,
    getAccountDeletionStatus,
    clearAccountDeletionReceipt,
  } = useAuth();
  const [isLoading, setIsLoading] = useState(false);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const loadingRef = useRef(false);

  useEffect(() => {
    if (options?.skipDiscovery || loginState || loadingRef.current) return;
    loadingRef.current = true;
    setIsLoading(true);
    void loadLoginState()
      .then((result) => {
        if (!result.success) setErrorCode(result.code);
      })
      .catch(() => setErrorCode('AUTH_SERVICE_UNAVAILABLE'))
      .finally(() => {
        loadingRef.current = false;
        setIsLoading(false);
      });
  }, [loadLoginState, loginState, options?.skipDiscovery]);

  const dispatch = useCallback(
    async (action: DesktopLoginAction): Promise<boolean> => {
      if (loadingRef.current && action.type !== 'cancel-browser') return false;
      loadingRef.current = true;
      setIsLoading(true);
      setErrorCode(null);
      try {
        const result = await dispatchLoginAction(action);
        if (!result.success) {
          setErrorCode(result.code === 'USER_CANCELLED' ? null : result.code);
          return false;
        }
        return true;
      } catch {
        setErrorCode('AUTH_REQUEST_FAILED');
        return false;
      } finally {
        loadingRef.current = false;
        setIsLoading(false);
      }
    },
    [dispatchLoginAction],
  );

  return {
    isLoading,
    errorCode,
    loginState,
    hasAccountDeletionReceipt,
    getAccountDeletionStatus,
    clearAccountDeletionReceipt,
    dispatch,
    clearError: () => setErrorCode(null),
  };
}
