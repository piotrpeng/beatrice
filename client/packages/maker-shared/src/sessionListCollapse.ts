// Modified by the Kwork project.
export const SESSION_LIST_COLLAPSE_MIN_VISIBLE_COUNT = 5;

export interface SessionListCollapseViewInput<T> {
  entries: readonly T[];
  minVisibleCount?: number;
  showAll: boolean;
  disableCollapse: boolean;
  isFiltering: boolean;
  isActiveEntry: (entry: T) => boolean;
  hasAttentionEntry: (entry: T) => boolean;
}

export interface SessionListCollapseView<T> {
  visibleEntries: readonly T[];
  isOverflowing: boolean;
  totalCount: number;
  hiddenCount: number;
}

export function getSessionListCollapseView<T>({
  entries,
  minVisibleCount = SESSION_LIST_COLLAPSE_MIN_VISIBLE_COUNT,
  showAll,
  disableCollapse,
  isFiltering,
  isActiveEntry,
  hasAttentionEntry,
}: SessionListCollapseViewInput<T>): SessionListCollapseView<T> {
  const totalCount = entries.length;
  const allVisible = {
    visibleEntries: entries,
    isOverflowing: false,
    totalCount,
    hiddenCount: 0,
  };

  if (showAll || disableCollapse || isFiltering) return allVisible;

  // 折叠规则:默认只显示前 N 条,两个安全例外 ——
  //   1. 需关注(完成/等待/出错)的条目始终显示,避免把"等你处理"的结果藏起来;
  //   2. 当前打开的会话若落在折叠区(罕见),整段展开,避免正在看的会话被收起。
  // 列表本身按活动时间倒序,今天的会话天然排在前 N 条里,不需要再按时间窗豁免。
  const visibleHeadCount = Math.max(0, Math.round(minVisibleCount));
  const isEntryVisible = (entry: T, index: number): boolean =>
    index < visibleHeadCount || hasAttentionEntry(entry);

  const activeInCollapsedRegion = entries.some(
    (entry, index) => isActiveEntry(entry) && !isEntryVisible(entry, index),
  );
  if (activeInCollapsedRegion) return allVisible;

  const visibleEntries = entries.filter(isEntryVisible);
  const hiddenCount = totalCount - visibleEntries.length;

  return {
    visibleEntries,
    isOverflowing: hiddenCount > 0,
    totalCount,
    hiddenCount,
  };
}
