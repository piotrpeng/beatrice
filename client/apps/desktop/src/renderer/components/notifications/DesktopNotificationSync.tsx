/**
 * 角落 Q 版通知在登录区根上的接线（Solo / Team 共用，挂在 ProtectedRoute）：
 * - 「始终 / 仅失焦 / 关闭」档位同步给 main（定时任务、Team 收件箱的弹窗在 main 判档位）
 * - 当前主题色同步给 main（卡片跟主题、深浅走）
 * - Team 收件箱新通知弹角色：只在主窗口挂（任务弹出窗、会话副窗口这些地址带 `?xxxWindow=1` 的都不挂），点角色才会跳到主窗口
 */
import { useEffect } from 'react';

import { useInboxBanner } from '@/features/team/inbox/useInboxBanner';
import { syncNotificationsEnabledToMain } from '@/hooks/useNotificationSettings';
import { syncChibiToastPaletteToMain } from '@/lib/chibiToastPalette';

export function DesktopNotificationSync() {
  useEffect(() => {
    syncNotificationsEnabledToMain();
    return syncChibiToastPaletteToMain();
  }, []);
  return /[?&]\w+Window=1(&|$)/.test(window.location.search) ? null : <TeamInboxBanner />;
}

function TeamInboxBanner() {
  useInboxBanner();
  return null;
}
