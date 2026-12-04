/**
 * 当前登录用户在控制面的身份（`GET /team/v1/me`）。整个渲染进程共用一份，换了登录账号就重取；拿不到时为 null。
 * 带着个人资料（「设置 → 个人资料」：关于你、时区，照 Multica user.profile_description / timezone），改资料走 `saveTeamMe`；
 * `onboarded_at` 是第一次走完 / 跳过 / 取消新建团队空间流程（或建了团队空间）的时间（照 Multica），流程结束调 `completeOnboarding`。
 *
 *   const me = useTeamMe();
 *   const isSelf = member.user_id === me?.id;
 */
import { useEffect, useState } from 'react';

import { useAuth } from '@/contexts/AuthContext';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';

import { teamApi } from './api';
import { setPreferredTimezone } from './timezone';

export interface TeamMe {
  id: string;
  username: string;
  display_name: string;
  /** 「关于你」，每次为他工作的数字员工运行时带上 */
  profile_description?: string;
  /** IANA 时区；空 = 跟随系统 */
  timezone?: string;
  /** 第一次走完 / 跳过新建团队空间流程（或建了团队空间）的时间；从没进过 Team 是 null */
  onboarded_at?: string | null;
  /** Solo 会话里的 AI 能否以你本人身份操作团队空间（默认开）；Server 上的用户设置 */
  solo_team_tools?: boolean;
  solo_quota_auto_resume?: boolean;
  team_quota_auto_retry?: boolean;
}

let cache: { key: string; promise: Promise<TeamMe | null> } | null = null;
const listeners = new Set<(me: TeamMe) => void>();

export function resetTeamMe(): void {
  cache = null;
  setPreferredTimezone(undefined);
}

function remember(me: TeamMe | null): TeamMe | null {
  if (me?.id) setPreferredTimezone(me.timezone);
  return me;
}

/** 不在组件里时取一次（同一份缓存）；`key` 是登录账号 id，`fresh` 时重新问服务端（要按最新的 onboarded_at 拿主意时） */
export function loadTeamMe(key: string, fresh = false): Promise<TeamMe | null> {
  if (fresh || cache?.key !== key) {
    const owner = getDataOwnerGeneration();
    const promise = teamApi
      .get<TeamMe>('/team/v1/me')
      .catch(() => null)
      .then((me) => {
        if (!isDataOwnerGenerationCurrent(owner)) return null;
        if (cache?.promise === promise) {
          if (!me?.id) cache = null;
          else remember(me);
        }
        return me?.id ? me : null;
      });
    cache = { key, promise };
  }
  return cache.promise;
}

/** 改个人资料（只改传的键），成功后所有 useTeamMe 跟着更新 */
export async function saveTeamMe(patch: Pick<TeamMe, 'profile_description' | 'timezone' | 'solo_team_tools' | 'solo_quota_auto_resume' | 'team_quota_auto_retry'>): Promise<TeamMe> {
  const owner = getDataOwnerGeneration();
  const me = await teamApi.patch<TeamMe>('/team/v1/me', patch);
  return isDataOwnerGenerationCurrent(owner) ? publish(me) : me;
}

/** 记下走完 / 跳过了新建团队空间流程（可重入） */
export async function completeOnboarding(): Promise<TeamMe> {
  const owner = getDataOwnerGeneration();
  const me = await teamApi.post<TeamMe>('/team/v1/me/onboarding/complete', {});
  return isDataOwnerGenerationCurrent(owner) ? publish(me) : me;
}

function publish(me: TeamMe): TeamMe {
  remember(me);
  if (cache) cache = { key: cache.key, promise: Promise.resolve(me) };
  listeners.forEach((fn) => fn(me));
  return me;
}

export function useTeamMe(): TeamMe | null {
  const key = useAuth().user?.id ?? '';
  const [me, setMe] = useState<TeamMe | null>(null);
  useEffect(() => {
    let alive = true;
    void loadTeamMe(key).then((value) => alive && setMe(value));
    listeners.add(setMe);
    return () => {
      alive = false;
      listeners.delete(setMe);
    };
  }, [key]);
  return me;
}
