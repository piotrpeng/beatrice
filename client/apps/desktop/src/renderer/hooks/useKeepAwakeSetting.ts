/**
 * useKeepAwakeSetting —— 「保持电脑唤醒」开关的渲染层数据(独立于设备列表)。
 * ---------------------------------------------------------------------------
 * keepAwake 落在 device-link settings store(main 用 powerSaveBlocker 防休眠),
 * 但 UI 上归入「应用行为」section,与「远程控制 / 我的设备」不在同一个 tab。为避免
 * 在「应用行为」里挂上 useDeviceLinkSettings 那套 设备列表读取 / presence 订阅,
 * 这里只做最小数据层:挂载时读一次 getState 取初值 + setKeepAwake 走 IPC(乐观更新
 * + toast + 失败回滚)。跨实例同步由 main 的文件变更监听负责(见 device-link/index.ts),
 * 渲染层只反映本进程当前值。
 */
// Modified by the Kwork project.

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';

const log = createLogger('useKeepAwakeSetting');

/**
 * @param active 产品模式下 keepAwake 通道不存在(device-link 整体不装载),调用方
 *   传 false 让本 hook 整个失活:不读 getState、不订阅 push,避免对着一台没有该
 *   IPC 的 main 发请求。
 */
export function useKeepAwakeSetting(active = true): {
  keepAwake: boolean;
  setKeepAwake: (next: boolean) => Promise<void>;
} {
  const { t } = useTranslation();
  const [keepAwake, setKeepAwakeState] = useState(false);
  const mounted = useRef(true);
  // Skip stale initial load if the user has already toggled the switch locally.
  const hasLocalEdit = useRef(false);

  useEffect(() => {
    mounted.current = true;
    if (!active) return;
    void window.electronAPI?.deviceLink
      ?.getState()
      .then((s) => {
        if (mounted.current && !hasLocalEdit.current) setKeepAwakeState(s.keepAwake);
      })
      .catch((err) => log.warn('load keepAwake failed', err));
    const offKeepAwake = window.electronAPI?.deviceLink?.onKeepAwakeChanged?.((p) => {
      if (mounted.current) setKeepAwakeState(p.keepAwake);
    });
    return () => {
      mounted.current = false;
      offKeepAwake?.();
    };
  }, [active]);

  const setKeepAwake = useCallback(
    async (next: boolean) => {
      const prev = keepAwake;
      hasLocalEdit.current = true;
      setKeepAwakeState(next);
      try {
        await window.electronAPI.deviceLink.setKeepAwake(next);
        toast.success(
          t(next ? 'settings.devices.toast.keepAwakeOn' : 'settings.devices.toast.keepAwakeOff'),
        );
      } catch (err) {
        log.warn('setKeepAwake failed', err);
        setKeepAwakeState(prev);
        toast.error(t('settings.devices.toast.keepAwakeToggleFailed'));
      }
    },
    [keepAwake, t],
  );

  return { keepAwake, setKeepAwake };
}
