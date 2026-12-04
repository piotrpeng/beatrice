/**
 * 我加入的团队空间 + 各空间待处理数量。取数失败时当空（只剩 Solo 和「新建团队空间」）。
 * 数据在共享缓存里（`workspaceKeys.list()`、`inboxKeys.unreadSummary()`），`space:*` / `member:*` / `inbox:*` / `reset` 由外壳上的实时同步失效。
 * 未读合计同步到任务栏 / Dock 角标（照 Multica useDesktopUnreadBadge）；没有团队空间时是 0，角标只算 Solo 会话。
 */
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect } from 'react';

import { teamQueryClient } from './query/client';
import { chatKeys, chatUnreadSummaryOptions, inboxKeys, spaceListOptions, unreadSummaryOptions, workspaceKeys } from './query/queries';

export interface TeamSpace {
  id: string;
  name: string;
  slug: string;
  icon?: string | null;
  role: 'owner' | 'admin' | 'member' | 'guest';
  issue_prefix: string;
  pinned_at?: string | null;
}

export interface TeamSpacesState {
  spaces: TeamSpace[];
  /** spaceId → 待处理数量 */
  unread: Record<string, number>;
  /** 空间列表至少成功取到过一次（失败时为 false，不据此判断「我已不在某空间」） */
  loaded: boolean;
  refresh: () => void;
}

const NO_SPACES: TeamSpace[] = [];
const NO_UNREAD: Record<string, number> = {};

export function useTeamSpaces(): TeamSpacesState {
  const spacesQuery = useQuery(spaceListOptions(), teamQueryClient);
  const unreadQuery = useQuery(unreadSummaryOptions(), teamQueryClient);
  const mac = window.electronAPI?.platform === 'darwin';
  const chatUnreadQuery = useQuery({ ...chatUnreadSummaryOptions(), enabled: mac }, teamQueryClient);
  const unread = unreadQuery.data ?? NO_UNREAD;

  const refresh = useCallback(() => {
    void teamQueryClient.invalidateQueries({ queryKey: workspaceKeys.list() });
    void teamQueryClient.invalidateQueries({ queryKey: inboxKeys.unreadSummary() });
    void teamQueryClient.invalidateQueries({ queryKey: chatKeys.unreadSummary() });
  }, []);

  // 只在取到时同步（挂载时的空初值、请求失败都不动角标，免得切模式时角标先清零再闪一次）
  useEffect(() => {
    if (!unreadQuery.data) return;
    const counts = mac ? [...Object.values(unreadQuery.data), ...Object.values(chatUnreadQuery.data ?? {})] :
      Object.values(unreadQuery.data);
    const total = counts.reduce((sum, n) => sum + n, 0);
    void window.electronAPI?.notificationSetTeamUnread?.(total)?.catch(() => undefined);
  }, [unreadQuery.data, chatUnreadQuery.data, mac]);

  return { spaces: spacesQuery.data ?? NO_SPACES, unread, loaded: spacesQuery.data !== undefined, refresh };
}
