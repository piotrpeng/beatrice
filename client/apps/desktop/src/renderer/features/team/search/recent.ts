/**
 * 最近打开过的任务、项目、数字员工、自动化（照 Multica recent-visits-store）：命令面板空查询时混排列出，任务那几条也用来认出当前页的任务。
 * 每个团队空间一份，存在 localStorage，最多 20 条，最新的在前。存的是打开那一刻的快照，面板里再拿缓存的列表换成最新的名字。
 */
export type RecentItem =
  | { type: 'issue'; id: string; identifier: string; title: string; status_category?: string | null }
  | { type: 'project'; id: string; title: string; icon: string }
  | { type: 'employee'; id: string; name: string; avatar: string }
  | { type: 'autopilot'; id: string; title: string };

export type RecentIssue = Extract<RecentItem, { type: 'issue' }>;

const MAX = 20;
const key = (spaceId: string) => `team.recent.${spaceId}`;
export function recentItems(spaceId: string): RecentItem[] {
  try {
    const raw = localStorage.getItem(key(spaceId));
    if (raw === null) return [];
    const list: unknown = JSON.parse(raw);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export const recentIssues = (spaceId: string): RecentIssue[] =>
  recentItems(spaceId).filter((i): i is RecentIssue => i.type === 'issue');

export function rememberRecent(spaceId: string, item: RecentItem): void {
  const next = [item, ...recentItems(spaceId).filter((i) => !(i.type === item.type && i.id === item.id))];
  writeRecent(spaceId, next.slice(0, MAX));
}

export function forgetRecent(spaceId: string, type: RecentItem['type'], ids: ReadonlySet<string>): void {
  writeRecent(spaceId, recentItems(spaceId).filter((item) => !(item.type === type && ids.has(item.id))));
}

function writeRecent(spaceId: string, items: RecentItem[]): void {
  try {
    localStorage.setItem(key(spaceId), JSON.stringify(items));
  } catch {
    // 存不下就不记
  }
}
