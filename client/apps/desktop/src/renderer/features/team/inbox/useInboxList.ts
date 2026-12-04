/** 收件箱及归档按通知组翻页，筛选与计数覆盖该视图的全部通知。 */
import { infiniteQueryOptions, keepPreviousData, useInfiniteQuery, useQueries, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { teamApi } from '../api';
import { refreshTeamQueries, teamQueryClient } from '../query/client';
import { inboxKeys, inboxListKeys } from '../query/queries';
import type { InboxItem, InboxView } from './inboxModel';

/** 已归档的筛选计数（照 Multica archived/facets）：覆盖全部归档，不只已翻到的页 */
export interface ArchivedFacets {
  statuses: Record<string, number>;
  priorities: Record<string, number>;
  actors: Record<string, number>;
  types?: Record<string, number>;
  projects?: Record<string, number>;
  assignees?: Record<string, number>;
  labels?: Record<string, number>;
  due_dates?: Record<string, number>;
  actor_names: Record<string, string>;
  unread_count: number;
  idle_count?: number;
  running_count?: number;
  received_dates?: Record<string, number>;
}

export interface ArchivedPage {
  items: InboxItem[];
  next_cursor: string | null;
  has_more: boolean;
}

/** 把「改一份通知数组」的函数套到缓存里的各种形状上：主列表（数组）、已归档分页（pages）、单查的一组（items）；别的（筛选计数）原样返回 */
export function mapInboxCache(old: unknown, fn: (items: InboxItem[]) => InboxItem[]): unknown {
  if (Array.isArray(old)) return fn(old as InboxItem[]);
  const o = old as { pages?: ArchivedPage[]; items?: InboxItem[] } | undefined;
  if (o && Array.isArray(o.pages)) return { ...o, pages: o.pages.map((p) => ({ ...p, items: fn(p.items ?? []) })) };
  if (o && Array.isArray(o.items)) return { ...o, items: fn(o.items) };
  return old;
}

/** 删除成功后先清本地旧行，再与服务端对账。实时连接断开时也生效。 */
export async function removeDeletedIssuesFromInbox(spaceId: string, issueIds: readonly string[]): Promise<void> {
  const inbox = { queryKey: inboxListKeys.all(spaceId) };
  const deleted = new Set(issueIds);
  await teamQueryClient.cancelQueries(inbox);
  teamQueryClient.setQueriesData(inbox, (old: unknown) =>
    mapInboxCache(old, (items) => items.filter((item) => !item.issue_id || !deleted.has(item.issue_id))));
  await Promise.all([
    teamQueryClient.invalidateQueries(inbox),
    teamQueryClient.invalidateQueries({ queryKey: inboxKeys.unreadSummary() }),
  ]);
}

export function refreshSnoozedInbox(spaceId: string): void {
  void refreshTeamQueries({ queryKey: inboxListKeys.all(spaceId) });
  void refreshTeamQueries({ queryKey: inboxKeys.unreadSummary() });
}

const groupItems = (rs: Array<{ data?: ArchivedPage }>) => rs.flatMap((r) => r.data?.items ?? []);
const EMPTY: InboxItem[] = [];

export function getInboxPage(base: string, query: string, cursor?: string | null, group?: string, signal?: AbortSignal) {
  const params = new URLSearchParams(query);
  if (cursor) params.set('cursor', cursor);
  if (group) params.set('group_id', group);
  return teamApi.get<ArchivedPage>(params.size ? `${base}?${params}` : base, signal);
}

function pageOptions(spaceId: string, archived: boolean, query: string) {
  const base = `/team/v1/spaces/${encodeURIComponent(spaceId)}/inbox`;
  return infiniteQueryOptions({
    queryKey: archived ? inboxListKeys.archived(spaceId, query) : inboxListKeys.main(spaceId, query),
    queryFn: ({ pageParam, signal }) => getInboxPage(archived ? `${base}/archived/page` : base, query, pageParam, undefined, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
}

export function useInboxList(
  spaceId: string, view: InboxView, query: string, selectedKey: string,
  groupKeyOf: (i: InboxItem) => string, filtersOpen: boolean, displayedKey = '', archiveWarmQuery?: string,
) {
  const base = `/team/v1/spaces/${encodeURIComponent(spaceId)}/inbox`;
  const archived = view === 'archived';
  const snoozed = view === 'snoozed';
  const pageUrl = archived ? `${base}/archived/page` : base;
  const paged = useInfiniteQuery({
    ...pageOptions(spaceId, archived, query),
    placeholderData: (data, previous) => previous?.queryKey[2] === (archived ? 'archived' : 'main') ? data : undefined,
    enabled: !!spaceId && !snoozed,
  }, teamQueryClient);

  const snoozedList = useQuery({
    queryKey: inboxListKeys.snoozed(spaceId),
    queryFn: ({ signal }) => teamApi.get<InboxItem[]>(`${base}/snoozed`, signal),
    enabled: !!spaceId && (snoozed || (view === 'inbox' && paged.isSuccess &&
      !paged.isPlaceholderData && paged.data?.pages.every((page) => page.items.length === 0))),
  }, teamQueryClient);

  const hasMainPage = view === 'inbox' && paged.isSuccess && !paged.isPlaceholderData;
  useEffect(() => {
    if (!spaceId || !hasMainPage || archiveWarmQuery === undefined) return;
    const archive = pageOptions(spaceId, true, archiveWarmQuery);
    // Existing archive data may have many pages. Only prepare a cold first page here.
    if (teamQueryClient.getQueryData(archive.queryKey) === undefined) {
      void teamQueryClient.prefetchInfiniteQuery(archive);
    }
  }, [spaceId, hasMainPage, archiveWarmQuery]);

  const facets = useQuery({
    queryKey: archived ? inboxListKeys.facets(spaceId, query) : inboxListKeys.activeFacets(spaceId, query),
    queryFn: ({ signal }) => teamApi.get<ArchivedFacets>(`${base}${archived ? '/archived' : ''}/facets?${query}`, signal),
    select: (f) => (f?.statuses ? f : null),
    placeholderData: keepPreviousData,
    enabled: !!spaceId && !snoozed && (archived || filtersOpen),
  }, teamQueryClient);

  const pageItems = useMemo(() => paged.data?.pages.flatMap((p) => p.items) ?? EMPTY, [paged.data]);
  const baseItems = snoozed ? snoozedList.data ?? EMPTY : pageItems;
  const active = snoozed ? snoozedList : paged;
  const loaded = !active.isPending || active.isError;
  const loadError = active.isError && !active.data;

  // 深链接到还没翻到的组，单独取一组。
  const [extraKeys, setExtraKeys] = useState<string[]>([]);
  const activeSelectedKey = view === 'inbox' ? selectedKey : '';
  const activeDisplayedKey = view === 'inbox' ? displayedKey : '';
  const groups = [...new Set([...extraKeys, activeSelectedKey, activeDisplayedKey].filter(Boolean))];
  const pageKeys = useMemo(() => new Set(baseItems.map(groupKeyOf)), [baseItems, groupKeyOf]);
  const extra = useQueries({
    queries: groups.map((key) => ({
      queryKey: archived ? inboxListKeys.group(spaceId, key) : inboxListKeys.activeGroup(spaceId, key),
      queryFn: ({ signal }) => getInboxPage(pageUrl, '', null, key, signal),
      enabled: !snoozed && ((key !== activeSelectedKey && key !== activeDisplayedKey) || (loaded && !pageKeys.has(key))),
    })),
    combine: groupItems,
  }, teamQueryClient);
  const raw = useMemo(() => {
    if (snoozed || extra.length === 0) return baseItems;
    const items = [...baseItems];
    const seen = new Set(pageKeys);
    for (const item of extra) {
      const key = groupKeyOf(item);
      if (seen.has(key)) continue;
      seen.add(key);
      // 当前详情与准备打开的组都留在原位置，归档时还能找到正确的下一条。
      const following = key === activeSelectedKey || key === activeDisplayedKey
        ? items.findIndex((other) => other.created_at < item.created_at
          || (other.created_at === item.created_at && other.id < item.id))
        : -1;
      if (following < 0) items.push(item);
      else items.splice(following, 0, item);
    }
    return items;
  }, [snoozed, baseItems, extra, groupKeyOf, pageKeys, activeSelectedKey, activeDisplayedKey]);

  const needsGroup = !snoozed && loaded && !!selectedKey && !extraKeys.includes(selectedKey)
    && !raw.some((i) => groupKeyOf(i) === selectedKey);
  useEffect(() => {
    if (needsGroup) setExtraKeys((keys) => (keys.includes(selectedKey) ? keys : [...keys, selectedKey]));
  }, [needsGroup, selectedKey]);

  const loadMore = useCallback(() => {
    if (paged.hasNextPage && !paged.isFetchingNextPage) void paged.fetchNextPage();
  }, [paged.hasNextPage, paged.isFetchingNextPage, paged.fetchNextPage]);
  const retry = useCallback(
    () => void (snoozed ? snoozedList.refetch() : paged.hasNextPage ? paged.fetchNextPage() : paged.refetch()),
    [snoozed, snoozedList, paged],
  );
  const refresh = useCallback(() => void teamQueryClient.invalidateQueries({ queryKey: inboxListKeys.all(spaceId) }), [spaceId]);
  const patch = useCallback(
    (fn: (items: InboxItem[]) => InboxItem[]) =>
      void teamQueryClient.setQueriesData({ queryKey: inboxListKeys.all(spaceId) }, (old: unknown) => mapInboxCache(old, fn)),
    [spaceId],
  );
  const rememberOpenGroup = useCallback((item: InboxItem) => {
    if (view !== 'inbox') return;
    // 已读后可能从当前筛选页消失。用无筛选的单组缓存保留已打开的详情，并继续跟服务端对账。
    teamQueryClient.setQueryData<ArchivedPage>(inboxListKeys.activeGroup(spaceId, groupKeyOf(item)), {
      items: [item],
      next_cursor: null,
      has_more: false,
    });
  }, [view, spaceId, groupKeyOf]);
  const resetExtra = useCallback(() => setExtraKeys([]), []);

  const snoozedDates = (Array.isArray(snoozedList.data) ? snoozedList.data : []).flatMap((item) => item.snoozed_until ? [item.snoozed_until] : []).sort();
  return {
    snoozedSummary: Array.isArray(snoozedList.data) ? { count: snoozedList.data.length, next: snoozedDates?.[0] } : undefined,
    raw, loaded, loadError,
    hasMore: !snoozed && !!paged.hasNextPage,
    loadingMore: !snoozed && paged.isFetchingNextPage,
    loadMoreError: !snoozed && paged.isFetchNextPageError,
    facets: snoozed ? null : (facets.data ?? null),
    loadMore, retry, refresh, patch, resetExtra, rememberOpenGroup,
  };
}
