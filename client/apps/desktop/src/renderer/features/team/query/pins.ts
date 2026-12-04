/** 置顶（个人偏好）的共享读写：侧栏、项目页、任务菜单、保存的视图都用同一份缓存（`pinKeys`）。 */
import { useQuery } from '@tanstack/react-query';

import { useAuth } from '@/contexts/AuthContext';

import type { TeamPinItem } from '../PinnedNav';
import { teamQueryClient } from './client';
import { pinKeys, pinListOptions } from './queries';

export function usePinList(spaceId: string) {
  const meId = useAuth().user?.id ?? '';
  return useQuery(pinListOptions(spaceId, meId), teamQueryClient);
}

/** 乐观改缓存里的置顶列表（还没取到时不动） */
export function patchPins(spaceId: string, update: (pins: TeamPinItem[]) => TeamPinItem[]): void {
  teamQueryClient.setQueriesData<TeamPinItem[]>({ queryKey: pinKeys.all(spaceId) }, (prev) => (prev ? update(prev) : prev));
}

export function refreshPins(spaceId: string): Promise<void> {
  return teamQueryClient.invalidateQueries({ queryKey: pinKeys.all(spaceId) });
}
