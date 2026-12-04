/**
 * Team 缓存（`teamQueryClient`，模块级、永不过期）的两件事，生命周期不同：
 *
 * - {@link TeamQueryProvider}：只提供 QueryClient，挂在用到团队数据的外壳上（Team 外壳、Solo 侧栏、任务弹出窗）
 * - {@link TeamRealtimeSync}：把实时事件接到缓存失效、换账号时清缓存。服务端事件只推不回放，没人订阅就丢了，
 *   所以它必须和缓存活得一样长：只挂在登录区的根（`ProtectedRoute`），不跟着外壳挂载 / 卸载。
 *   曾挂在外壳上，应用设置页（隐藏整个侧栏）期间的事件全丢，回到 Team 一直是旧数据；`realtimeMount.test.ts` 拦着。
 */
import { QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useRef, type ReactNode } from 'react';

import { useAuth } from '@/contexts/AuthContext';

import { commentDrafts } from '../comments/drafts';
import { useTeamEvents } from '../events';
import { issueDrafts } from '../issues/draftStore';
import { loadTeamMe } from '../useTeamMe';
import { teamQueryClient } from './client';
import { useTeamRealtimeSync } from './realtime';

export function TeamRealtimeSync() {
  useTeamRealtimeSync();
  // 换账号后上一个人的缓存不能留着（缓存永不过期）
  const userId = useAuth().user?.id ?? null;
  // 别处删了团队空间、把我移出时清掉那个空间的评论 / 建任务草稿（照 Multica use-realtime-sync）；自己删 / 离开在设置页里清。
  // 草稿也是模块级的，和缓存一样不能只在 Team 外壳挂着时才听
  useTeamEvents((e) => {
    const p = (e.payload ?? {}) as { space_id?: string; user_id?: string };
    const spaceId = p.space_id || e.space_id;
    if (!spaceId) return;
    const clear = () => {
      commentDrafts.clearSpace(spaceId);
      issueDrafts.delete(spaceId);
    };
    if (e.type === 'space:deleted') clear();
    else if (e.type === 'member:removed' && userId && p.user_id)
      void loadTeamMe(userId).then((me) => me?.id === p.user_id && clear());
  });
  const last = useRef(userId);
  useEffect(() => {
    if (last.current !== userId) {
      last.current = userId;
      teamQueryClient.clear();
    }
  }, [userId]);
  return null;
}

export function TeamQueryProvider({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={teamQueryClient}>{children}</QueryClientProvider>;
}
