/**
 * 当前团队空间的详情 + 成员，设置·通用 / 成员共用。`space:*` / `member:*` / `reset` 由实时同步失效这两份缓存。
 */
import { useQuery } from '@tanstack/react-query';
import { useCallback } from 'react';

import { teamQueryClient } from '../query/client';
import { memberListOptions, spaceDetailOptions, workspaceKeys } from '../query/queries';
import { useTeamMe } from '../useTeamMe';

export type SpaceRole = 'owner' | 'admin' | 'member' | 'guest';

export interface SpaceDetail {
  id: string;
  name: string;
  slug: string;
  description: string;
  context: string;
  icon: string;
  issue_prefix: string;
  settings: Record<string, unknown>;
  role: SpaceRole;
}

export interface SpaceMember {
  space_id: string;
  user_id: string;
  role: SpaceRole;
  username: string;
  display_name: string;
  avatar?: string;
  kind: string;
  created_at: string;
}

export interface SpaceState {
  space: SpaceDetail | null;
  members: SpaceMember[];
  /** 当前用户的 user_id（`GET /team/v1/me`）；拿不到时为 null */
  myId: string | null;
  error: unknown;
  refresh: () => void;
}

const NO_MEMBERS: SpaceMember[] = [];

export function useSpace(spaceId: string): SpaceState {
  const me = useTeamMe();
  const detail = useQuery(spaceDetailOptions(spaceId), teamQueryClient);
  const membersQuery = useQuery(memberListOptions(spaceId), teamQueryClient);

  const refresh = useCallback(() => {
    void teamQueryClient.invalidateQueries({ queryKey: workspaceKeys.detail(spaceId) });
    void teamQueryClient.invalidateQueries({ queryKey: workspaceKeys.members(spaceId) });
  }, [spaceId]);

  return {
    space: detail.data ?? null,
    members: (membersQuery.data as SpaceMember[] | undefined) ?? NO_MEMBERS,
    myId: me?.id ?? null,
    error: detail.error,
    refresh,
  };
}
