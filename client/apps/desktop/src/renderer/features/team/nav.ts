/**
 * Team 页面的路径约定：`#/team/:spaceId/<页面>`。
 *
 *   const spaceId = useTeamSpaceId();
 *   navigate(teamPath(spaceId, `issues/${issue.id}`));
 *
 * 团队空间设置不在 Team 外壳里：它是设置页（`/settings`）下面的「团队空间」一块，`?space=` 是哪个空间、`?team=` 是哪个分区。
 */
import { createContext, useContext } from 'react';
import { useParams } from 'react-router-dom';

export function teamPath(spaceId: string, page = 'inbox'): string {
  return `/team/${encodeURIComponent(spaceId)}/${page}`;
}

/** 深链 kwork://team/... 落到哪个页面（Solo、Team 两个外壳共用） */
export function teamDeepLinkPath(
  link: { type: 'team-issue'; spaceId: string; issueId: string; deliverable?: string } | { type: 'team-project'; spaceId: string; projectId: string } | { type: 'team-chat'; spaceId: string; chatId: string; messageClientId?: string },
): string {
  if (link.type === 'team-issue') {
    const query = link.deliverable ? `?deliverable=${encodeURIComponent(link.deliverable)}` : '';
    return teamPath(link.spaceId, `issues/${encodeURIComponent(link.issueId)}${query}`);
  }
  if (link.type === 'team-project') return teamPath(link.spaceId, `projects/${encodeURIComponent(link.projectId)}`);
  const message = link.messageClientId ? `&message=${encodeURIComponent(link.messageClientId)}` : '';
  return teamPath(link.spaceId, `chat?session=${encodeURIComponent(link.chatId)}${message}`);
}

/**
 * 导航到这里的页面不记入「上次所在」（删任务后的落点）。TeamLayout 看 location.state 上的这个标记。
 * 删掉的详情页还留在记录里，切回时 resolveModePath 会确认它打不开，回收件箱。
 */
export const SKIP_ROUTE_MEMORY = { skipRouteMemory: true } as const;

/** 团队空间设置的某个分区；`extra` 是分区自己认的参数（如 `workflow`、`install`） */
export function teamSettingsPath(spaceId: string, tab = 'general', extra: Record<string, string> = {}): string {
  return `/settings?${new URLSearchParams({ space: spaceId, team: tab, ...extra }).toString()}`;
}

/** 设置页里给团队空间那一块的分区提供空间 id（那里的路由没有 `:spaceId`） */
export const TeamSpaceIdContext = createContext<string>('');

/** 当前团队空间 id；只能在 TeamLayout 下的页面、或设置页的团队空间分区里用。 */
export function useTeamSpaceId(): string {
  const fromSettings = useContext(TeamSpaceIdContext);
  const fromRoute = useParams<{ spaceId: string }>().spaceId;
  return fromSettings || fromRoute || '';
}

/** 「设置」入口去哪：在团队空间里打开这个空间的设置，其他地方打开应用设置 */
export function useSettingsPath(): string {
  const spaceId = useParams<{ spaceId: string }>().spaceId;
  return spaceId ? teamSettingsPath(spaceId) : '/settings';
}
