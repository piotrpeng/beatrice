/**
 * 桌面当前模式：`solo` 或 `team:<spaceId>`，按账号（dataOwnerId）分 key 存 localStorage。
 * 同步写入：发版重启走 app.exit()，异步写会丢。打开桌面时 `/` 按它跳回上次所在模式。
 *
 * 每个模式还各记一份最近所在的完整路由（含详情页 id），切回这个模式时回到那里（照 Multica 桌面端
 * 每个工作区各自保留标签页）。
 */
import { decodeTeamError, teamApi } from './api';
import { teamPath } from './nav';

export type AppMode = 'solo' | `team:${string}`;

const BASE_KEY = 'team.mode.v1';

function storageKey(ownerId: string): string {
  return `${BASE_KEY}.owner.${encodeURIComponent(ownerId)}`;
}

export function teamMode(spaceId: string): AppMode {
  return `team:${spaceId}`;
}

export function modeSpaceId(mode: AppMode): string | null {
  return mode.startsWith('team:') && mode.length > 5 ? mode.slice(5) : null;
}

export function loadMode(ownerId: string | null): AppMode {
  if (!ownerId) return 'solo';
  try {
    const raw = localStorage.getItem(storageKey(ownerId));
    if (raw && raw.startsWith('team:') && raw.length > 5) return raw as AppMode;
  } catch {
    // localStorage 不可用时回 Solo
  }
  return 'solo';
}

export function saveMode(ownerId: string | null, mode: AppMode): void {
  if (!ownerId) return;
  try {
    localStorage.setItem(storageKey(ownerId), mode);
  } catch {
    // 写不进去只影响下次启动回到哪
  }
}

/** 模式的首页：Solo 回会话区，Team 回该空间的收件箱。 */
export function modeHomePath(mode: AppMode): string {
  const spaceId = modeSpaceId(mode);
  return spaceId ? teamPath(spaceId) : '/cc-agent';
}

const ROUTES_KEY = 'team.lastRoute.v1';
/** ponytail: 只留最近 30 个模式的位置，删掉的团队空间靠它挤出去 */
const MAX_ROUTES = 30;

function routesKey(ownerId: string): string {
  return `${ROUTES_KEY}.owner.${encodeURIComponent(ownerId)}`;
}

function readRoutes(ownerId: string): Record<string, string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(routesKey(ownerId)) ?? '{}') as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** 记下这个模式当前所在的路由（pathname + search）；只认属于这个模式的路由。 */
export function saveRoute(ownerId: string | null, mode: AppMode, path: string): void {
  if (!ownerId) return;
  const spaceId = modeSpaceId(mode);
  const own = spaceId ? path.startsWith(teamPath(spaceId, '')) : !path.startsWith('/team/') && !path.startsWith('/settings');
  if (!own) return;
  const routes = readRoutes(ownerId);
  delete routes[mode]; // 重新插到最后，按最近使用排
  routes[mode] = path;
  const keys = Object.keys(routes);
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_ROUTES))) delete routes[key];
  try {
    localStorage.setItem(routesKey(ownerId), JSON.stringify(routes));
  } catch {
    // 写不进去只影响下次切回来停在哪
  }
}

export function loadRoute(ownerId: string | null, mode: AppMode): string | null {
  if (!ownerId) return null;
  const path = readRoutes(ownerId)[mode];
  return typeof path === 'string' && path.startsWith('/') ? path : null;
}

const DETAIL_RE = /^\/team\/[^/]+\/(issues|projects|autopilots|employees|squads|skills)\/([^/?#]+)/;

/**
 * 切到某个模式时去哪：记过位置就回那里，没记过用 `fallback`（默认是模式首页）。
 * 记的是团队空间里的详情页时先确认它还打得开，删了、没权限就回收件箱，取不到（断网）照旧回原处；Solo 的会话被删由 Solo 自己退回新会话。
 */
export async function resolveModePath(ownerId: string | null, mode: AppMode, fallback = modeHomePath(mode)): Promise<string> {
  const path = loadRoute(ownerId, mode);
  if (!path) return fallback;
  const detail = path.match(DETAIL_RE);
  if (!detail) return path;
  try {
    await teamApi.get(`/team/v1/${detail[1]}/${detail[2]}`);
    return path;
  } catch (error) {
    // 只有确认打不开（删了 404、没权限 403）才回收件箱；网络抖一下照旧回原处，详情页自己会重试
    const { status } = decodeTeamError(error);
    return status === 404 || status === 403 ? modeHomePath(mode) : path;
  }
}
