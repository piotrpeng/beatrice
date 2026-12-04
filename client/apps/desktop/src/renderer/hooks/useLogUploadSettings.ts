// Modified by the Kwork project.
import { useCallback, useEffect, useState } from 'react';

export interface LogUploadSettingsState {
  /** 当前是否登录着一台 Server(= 日志有地方可传)。false = 功能整体关闭。 */
  targetConfigured: boolean;
  /** 手动上传是否可用 = 已登录。 */
  manualUploadAvailable: boolean;
  loading: boolean;
}

const INITIAL: LogUploadSettingsState = {
  targetConfigured: false,
  manualUploadAvailable: false,
  loading: true,
};

function normalize(payload: LogUploadSettingsPayload): LogUploadSettingsState {
  return {
    targetConfigured: payload.targetConfigured === true,
    manualUploadAvailable: payload.manualUploadAvailable === true,
    loading: false,
  };
}

/**
 * 客户端日志上报设置的 renderer 视图态。
 *
 * 真相在 main(当前 AWB 登录态);这里只读快照 + 订阅广播,保证多窗口同时开着设置页时
 * 不会各说各话。初始态一律 fail closed(全 false):IPC 还没回来时不该显示成「可用」。
 *
 * 例行上报（每天一次）没有开关，所以这里没有 set / reset —— 只剩「查状态」。
 */
export function useLogUploadSettings(): { state: LogUploadSettingsState } {
  const [state, setState] = useState<LogUploadSettingsState>(INITIAL);

  useEffect(() => {
    let cancelled = false;
    // IPC 往返期间登录态可能已经变了，而广播先一步到达。那条广播比初始快照新，
    // 不能被这里的旧结果覆盖(同 useAnalyticsSettings 的处理)。
    let sawBroadcast = false;
    void window.electronAPI
      .getLogUploadSettings()
      .then((payload) => {
        if (cancelled || sawBroadcast) return;
        setState(normalize(payload));
      })
      .catch(() => {
        if (!cancelled && !sawBroadcast) {
          setState((current) => ({ ...current, loading: false }));
        }
      });
    const unsubscribe = window.electronAPI.onLogUploadSettingsChange((payload) => {
      if (cancelled) return;
      sawBroadcast = true;
      setState(normalize(payload));
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  return { state };
}
