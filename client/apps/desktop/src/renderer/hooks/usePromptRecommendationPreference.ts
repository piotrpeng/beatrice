// Modified by the Kwork project.
import { useCallback, useEffect, useState } from 'react';

/**
 * 真源在 main 侧 prompt-recommendation-settings.json(按账户隔离):推荐会向 Server
 * 发付费调用,开关不能只活在某个渲染进程的 localStorage 里。
 *
 * localStorage 保留为**同步镜像**:事件处理器(Tab 接受、发送链)需要同步读到开关,
 * 而 IPC 是异步的。挂载时用 main 的值回填镜像,写入时两边一起写。
 */
export const PROMPT_RECOMMENDATION_KEY = 'prompt-recommendation-enabled';

/** Module-level memory is the synchronous source of truth for event handlers. */
let memoryValue: boolean | null = null;

const listeners = new Set<() => void>();
const lifecycleListeners = new Set<(enabled: boolean) => void>();

function notifyPreferenceChanged(enabled: boolean): void {
  listeners.forEach((fn) => fn());
  lifecycleListeners.forEach((fn) => fn(enabled));
}

function readFromStorage(): boolean {
  try {
    return localStorage.getItem(PROMPT_RECOMMENDATION_KEY) !== 'false';
  } catch {
    return true;
  }
}

export function getPromptRecommendationPreference(): boolean {
  if (memoryValue !== null) return memoryValue;
  memoryValue = readFromStorage();
  return memoryValue;
}

/** 跨窗口 storage push 同步模块级真值；Store 与 hook 共用，避免首次 render 读旧缓存。 */
export function syncPromptRecommendationPreferenceFromStorageValue(
  storageValue: string | null,
): boolean {
  memoryValue = storageValue !== 'false';
  notifyPreferenceChanged(memoryValue);
  return memoryValue;
}

export function usePromptRecommendationPreference(): {
  enabled: boolean;
  setEnabled: (next: boolean) => void;
} {
  const [enabled, setState] = useState<boolean>(getPromptRecommendationPreference);

  const setEnabled = useCallback((next: boolean) => {
    memoryValue = next;
    setState(next);
    // main 是真源;失败不回滚本地状态(下次挂载会从 main 重新回填)。
    void window.electronAPI?.maker?.promptRecommendationSet?.(next).catch(() => undefined);
    try {
      // 持久化用户显式选择，与「从未自定义」明确区分。
      // 若未来版本默认值变化，显式设为 true 的用户不受影响。
      localStorage.setItem(PROMPT_RECOMMENDATION_KEY, next ? 'true' : 'false');
    } catch {
      // localStorage 不可用 → 静默; 模块级内存值仍在本渲染进程内生效。
    }
    notifyPreferenceChanged(next);
  }, []);

  useEffect(() => {
    const sync = () => setState(getPromptRecommendationPreference());
    // 当所有 hook 实例都卸载后再次挂载时，跨窗口的 storage 事件可能已被错失，
    // 此时 memoryValue 仍是旧值。在添加第一个 listener 前从 storage 刷新缓存，
    // 确保多窗口切换场景下不会读到过期的偏好状态。
    if (listeners.size === 0) {
      memoryValue = readFromStorage();
      setState(memoryValue);
    }
    listeners.add(sync);
    // 从 main 回填一次:localStorage 只是同步镜像,新窗口 / 换账户后可能是空或旧值。
    let cancelled = false;
    void window.electronAPI?.maker
      ?.promptRecommendationGet?.()
      .then(({ enabled: fromMain }) => {
        if (cancelled || fromMain === memoryValue) return;
        memoryValue = fromMain;
        try {
          localStorage.setItem(PROMPT_RECOMMENDATION_KEY, fromMain ? 'true' : 'false');
        } catch {
          // localStorage 不可用 → 镜像失效,模块级内存值仍然生效。
        }
        notifyPreferenceChanged(fromMain);
      })
      .catch(() => undefined);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== PROMPT_RECOMMENDATION_KEY) return;
      syncPromptRecommendationPreferenceFromStorageValue(event.newValue);
    };
    window.addEventListener('storage', onStorage);
    return () => {
      cancelled = true;
      listeners.delete(sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  return { enabled, setEnabled };
}

/** 运行期消费者订阅偏好变化（推荐状态 Store 用于全局清理）。 */
export function subscribePromptRecommendationPreference(
  listener: (enabled: boolean) => void,
): () => void {
  lifecycleListeners.add(listener);
  return () => lifecycleListeners.delete(listener);
}

/** Test-only reset for the module-level source of truth. */
export function _resetPromptRecommendationPreferenceForTests(): void {
  memoryValue = null;
  listeners.clear();
  lifecycleListeners.clear();
}
