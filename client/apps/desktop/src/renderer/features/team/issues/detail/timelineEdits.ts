/**
 * 时间线的本地改动（照 Multica 的 useCreateComment / useResolveComment 直接改缓存，不整条重取）：
 * 发评论把返回的评论并进去，设为结论 / 重新打开先改本地、失败再回滚，重取回来的数据没变就不换引用。
 */
import type { TeamComment, TimelineEntry } from '../types';
import type { TimelineData } from '../../query/issueDetail';

type CommentEntry = Extract<TimelineEntry, { type: 'comment' }>;

const chronological = (a: TimelineEntry, b: TimelineEntry) =>
  a.created_at === b.created_at ? a.id.localeCompare(b.id) : a.created_at < b.created_at ? -1 : 1;

export function mergeTimelineEntries(groups: readonly (readonly TimelineEntry[])[]): TimelineEntry[] {
  const byId = new Map<string, TimelineEntry>();
  for (const entries of groups) {
    for (const entry of entries) if (!byId.has(entry.id)) byId.set(entry.id, entry);
  }
  return [...byId.values()].sort(chronological);
}

/** 实时和乐观更新保留每页的游标与划分，跨页重复的讨论根一起更新。 */
export function updateTimeline(
  timeline: TimelineData,
  update: (entries: TimelineEntry[]) => TimelineEntry[] | null,
): TimelineData | null {
  const current = mergeTimelineEntries(timeline.pages.map((p) => p.entries));
  const next = update(current);
  if (!next) return null;
  if (next === current) return timeline;
  const before = new Set(current.map((entry) => entry.id));
  const byId = new Map(next.map((entry) => [entry.id, entry]));
  const inserted = next.filter((entry) => !before.has(entry.id));
  const pages = timeline.pages.map((page, index) => {
    const entries = page.entries.flatMap((entry) => byId.get(entry.id) ?? []);
    if (index === 0 && inserted.length) entries.push(...inserted);
    const shared = reuseEntries(page.entries, entries.sort(chronological));
    return shared === page.entries ? page : { ...page, entries: shared };
  });
  return pages.every((p, i) => p === timeline.pages[i]) ? timeline : { ...timeline, pages };
}

/** 评论接口返回的评论 → 时间线条目（时间线里 `type` 是条目种类，评论自己的类型在 `comment_type`） */
export function toCommentEntry(c: TeamComment): CommentEntry {
  const { trigger_outcomes: _outcomes, ...rest } = c;
  return { ...rest, type: 'comment', comment_type: c.type };
}

const cleared = { resolved_at: null, resolved_by_type: null, resolved_by_id: null, conclusion_comment_id: null };

/**
 * 并入一条评论，按 id 去重（实时事件可能先到）；已有就覆盖。
 * 新回复落在已解决的讨论里，服务端会自动重开它，这里同步清掉。
 */
export function upsertComment(entries: TimelineEntry[], comment: TeamComment): TimelineEntry[] {
  const entry = toCommentEntry(comment);
  if (entries.some((e) => e.id === entry.id)) return entries.map((e) => (e.id === entry.id ? entry : e));
  const next = entries.map((e) =>
    e.type === 'comment' && e.id === entry.thread_root_id && entry.id !== entry.thread_root_id && e.resolved_at ? { ...e, ...cleared } : e,
  );
  return [...next, entry].sort(chronological);
}

export interface Resolution {
  resolved_at: string | null;
  resolved_by_type: string | null;
  resolved_by_id: string | null;
  conclusion_comment_id: string | null;
}

export const resolutionOf = (root: TeamComment): Resolution => ({
  resolved_at: root.resolved_at,
  resolved_by_type: root.resolved_by_type,
  resolved_by_id: root.resolved_by_id,
  conclusion_comment_id: root.conclusion_comment_id,
});

/** 改一条讨论的结论状态（结论存在讨论首条上，所以一条讨论天然只有一个结论） */
export function applyResolution(entries: TimelineEntry[], rootId: string, next: Resolution | null): TimelineEntry[] {
  return entries.map((e) => (e.type === 'comment' && e.id === rootId ? { ...e, ...(next ?? cleared) } : e));
}

/**
 * 重取回来的时间线：每条和旧的内容一样就沿用旧对象，全部一样就返回旧数组，
 * 这样发评论后事件触发的那一次对账不会让整条时间线重画。
 */
export function reuseEntries(prev: TimelineEntry[], next: TimelineEntry[]): TimelineEntry[] {
  const old = new Map(prev.map((e) => [e.id, e]));
  let same = prev.length === next.length;
  const merged = next.map((e, i) => {
    const o = old.get(e.id);
    const keep = o !== undefined && JSON.stringify(o) === JSON.stringify(e);
    if (!keep || prev[i] !== o) same = false;
    return keep ? o : e;
  });
  return same ? prev : merged;
}
