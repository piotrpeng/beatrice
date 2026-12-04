/**
 * 评论串整串收起（照 Multica comment-collapse-store）：按任务记住哪些串收起，只存本机，默认全部展开。
 * 命令面板的「收起全部评论 / 展开全部评论」用 `setThreadRoots` 登记的当前任务的串首评论 id 批量改。
 */
import { useCallback, useSyncExternalStore } from 'react';

const STORAGE_KEY = 'kwork.team.threadFold.v1';

type Folded = Record<string, string[]>;

function read(): Folded {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') as unknown;
    return raw && typeof raw === 'object' ? (raw as Folded) : {};
  } catch {
    return {};
  }
}

let folded: Folded | null = null;
const listeners = new Set<() => void>();
const current = () => (folded ??= read());

function write(next: Folded) {
  folded = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 存不下就只在这次打开期间生效
  }
  listeners.forEach((l) => l());
}

function put(issueId: string, ids: string[]) {
  const { [issueId]: _old, ...rest } = current();
  write(ids.length ? { ...rest, [issueId]: ids } : rest);
}

export function toggleThreadFold(issueId: string, rootId: string) {
  const ids = current()[issueId] ?? [];
  put(issueId, ids.includes(rootId) ? ids.filter((i) => i !== rootId) : [...ids, rootId]);
}

const roots = new Map<string, { all: string[]; resolved: string[] }>();
/** 已解决的串里展开了其余回复的（只在本次打开期间有效，和 Multica 一样不记住） */
let openResolved: Record<string, string[]> = {};

/** Timeline 登记当前任务有哪些评论串、哪些已解决（卸载时传空） */
export function setThreadRoots(issueId: string, all: string[], resolved: string[] = []) {
  if (all.length) roots.set(issueId, { all, resolved });
  else roots.delete(issueId);
}

function putResolved(issueId: string, ids: string[]) {
  const { [issueId]: _old, ...rest } = openResolved;
  openResolved = ids.length ? { ...rest, [issueId]: ids } : rest;
  listeners.forEach((l) => l());
}

/** 离开任务详情时丢掉「已解决的串展开了」的临时状态 */
export const forgetResolvedExpanded = (issueId: string) => {
  if (issueId in openResolved) putResolved(issueId, []);
};

/** 收起全部：每串整串收起，已解决的串也回到只露结论 */
export function foldAllThreads(issueId: string) {
  put(issueId, [...(roots.get(issueId)?.all ?? [])]);
  putResolved(issueId, []);
}

/** 展开全部：整串展开，已解决的串也露出全部回复 */
export function unfoldAllThreads(issueId: string) {
  put(issueId, []);
  putResolved(issueId, [...(roots.get(issueId)?.resolved ?? [])]);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const NO_IDS: readonly string[] = [];

export function useTimelineSearchFolds(issueId: string) {
  const collapsed = useSyncExternalStore(subscribe, () => current()[issueId] ?? NO_IDS);
  const expandedResolved = useSyncExternalStore(subscribe, () => openResolved[issueId] ?? NO_IDS);
  return { collapsed, expandedResolved };
}

/** 和线程的呈现共用规则：默认保留已解决讨论的首条和结论，没有结论时仅显示摘要行。 */
export function resolveThreadVisibility(resolved: boolean, expanded: boolean, conclusionId: string | null, quickAction: boolean) {
  return {
    summaryOnly: resolved && !expanded && !conclusionId && !quickAction,
    onlyReplyId: resolved && !expanded ? conclusionId : undefined,
  };
}

export function useThreadFold(issueId: string, rootId: string): [boolean, () => void] {
  const isFolded = useSyncExternalStore(subscribe, () => current()[issueId]?.includes(rootId) ?? false);
  return [isFolded, useCallback(() => toggleThreadFold(issueId, rootId), [issueId, rootId])];
}

/** 已解决的串是否展开了全部回复 */
export function useResolvedExpanded(issueId: string, rootId: string): [boolean, (open: boolean) => void] {
  const open = useSyncExternalStore(subscribe, () => openResolved[issueId]?.includes(rootId) ?? false);
  const set = useCallback(
    (v: boolean) => {
      const ids = (openResolved[issueId] ?? []).filter((i) => i !== rootId);
      putResolved(issueId, v ? [...ids, rootId] : ids);
    },
    [issueId, rootId],
  );
  return [open, set];
}

/** 测试用：丢掉内存缓存，下次从 localStorage 重读。 */
export function resetThreadFoldForTest() {
  folded = null;
  roots.clear();
  openResolved = {};
}
