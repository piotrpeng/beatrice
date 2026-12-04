/**
 * 任务列表缓存的原位更新（照 Multica packages/core/issues 的 ws-updaters / mutations）。
 *
 * 列表 / 看板 / 泳道 / 表格 / 我的任务各是 `issueListKeys.list` 下的一份 `IssueListData`。
 * 一条任务变了，不重取整张列表，而是在每份缓存里就地改那一条：
 * - 先看 revision：事件 / 响应比缓存里的旧或一样就丢掉（乐观改动不带 revision，总是生效）；
 * - 换了组（状态 / 负责人 / 项目 / 单选属性）：任务本身在客户端分组里自然落进新组，组的条数和已加载数跟着挪；
 * - 拿不准的才失效重取：筛选条件相关的字段变了、排序字段变了、改动跨过「隐藏的状态」、列表还有没加载的尾巴而这条改动会挪组 / 改序。
 *
 * `applyIssueChange` 是共用入口：实时事件、乐观更新、写入成功后的落定都走它，任务详情那边的缓存也可以复用同一个入口。
 * 返回值是「拿不准、需要失效」的 query key，调用方决定什么时候 invalidate（实时同步里 100ms 合并）。
 */
import type { QueryClient, QueryKey } from '@tanstack/react-query';

import type { TeamEvent } from '../events';
import type { IssueFilters, MyIssuesScope } from '../issues/useIssues';
import type { TeamIssue } from '../issues/types';
import { refreshTeamQueries } from './client';
import { issueDetailKeys } from './issueDetail';
import { issueKeys, issueListKeys, projectKeys } from './queries';

/** 本机手动建任务，从服务端回包取实际项目和父任务（可能继承了预填以外的值）。 */
export function refreshCreatedIssue(spaceId: string, issue: Pick<TeamIssue, 'project_id' | 'parent_id'>): void {
  void refreshTeamQueries({ queryKey: issueKeys.all(spaceId) });
  if (issue.project_id) void refreshTeamQueries({ queryKey: projectKeys.all(spaceId) });
  if (issue.parent_id) void refreshTeamQueries({ queryKey: issueDetailKeys.children(issue.parent_id) });
}

/** 一份列表缓存的内容（含按组分页的状态和「哪些字段变了要重取」的判据） */
export interface IssueListData {
  issues: TeamIssue[];
  total: number;
  /** 每次列表重取都换一个标记，防止旧分页回包合进新快照。 */
  fetchVersion: symbol;
  /** 按组分页的分组方式；没分组为 null */
  groupBy: string | null;
  /** 按组分页时每组的全量条数 / 已加载条数 */
  totals: Record<string, number>;
  loaded: Record<string, number>;
  hiddenTotal: number;
  hiddenStatuses: string[];
  /** 请求里要求隐藏（不进任何组、只计数）的状态 */
  hide: string[];
  /** 翻过页的组重取时取到这么多（不把翻过的页收回去）；没翻过的组不在里面，只取第一页 */
  depths: Record<string, number>;
  /** 支持就地插入新建顶层任务时的默认页大小。带服务端筛选、非默认排序或分组时没有。 */
  createPageSize?: number;
  /** 已在列表里的任务，这些字段变了就拿不准它还在不在（`*` = 任何改动） */
  leaveOn: string[];
  /** 不在列表里的任务，这些字段变了就拿不准它会不会进来 */
  joinOn: string[];
  /** 排序用到的字段（不含 position）：变了要重取 */
  sortOn: string[];
  /** 按手动顺序排：position 变了就地重排 */
  byPosition: boolean;
}

const ANY = '*';
const ASSIGNEE_FIELDS = ['assignee_type', 'assignee_id'];

/** 从筛选 / 范围 / 排序 / 分组算出 `IssueListData` 里的判据 */
export function listCriteria(filters: IssueFilters, scope: MyIssuesScope | undefined): Pick<IssueListData, 'leaveOn' | 'joinOn' | 'sortOn' | 'byPosition'> {
  const on = new Set<string>();
  if (filters.status?.length || filters.status_category?.length) on.add('status');
  if (filters.priority?.length) on.add('priority');
  if (filters.assignee?.length || filters.assignee_types?.length || filters.my_work) ASSIGNEE_FIELDS.forEach((f) => on.add(f));
  if (filters.project?.length || filters.project_status?.length) on.add('project_id');
  if (filters.label?.length) on.add('labels');
  if (filters.parent_id) on.add('parent_id');
  if (filters.q?.trim()) ['title', 'description'].forEach((f) => on.add(f));
  if (filters.property && Object.keys(filters.property).length) on.add('properties');
  if (filters.updated_from || filters.updated_to) on.add(ANY);
  const leave = new Set(on);
  const join = new Set(on);
  // 我的任务：分给我 / 我创建 / 我参与。已在里面的只有换负责人才可能出去，不在里面的任何改动都可能因参与而进来
  if (scope === 'assigned') ASSIGNEE_FIELDS.forEach((f) => (leave.add(f), join.add(f)));
  else if (scope === 'involved' || scope === 'all') {
    ASSIGNEE_FIELDS.forEach((f) => leave.add(f));
    join.add(ANY);
  }
  const sort = filters.sort ?? 'position';
  const sortOn = sort === 'position' ? [] : sort === 'updated_at' ? [ANY] : sort.startsWith('property:') ? ['properties'] : [sort];
  return { leaveOn: [...leave], joinOn: [...join], sortOn, byPosition: sort === 'position' };
}

const touches = (fields: readonly string[], changes: readonly string[] | undefined): boolean =>
  fields.length > 0 && (!changes || fields.includes(ANY) || changes.some((c) => fields.includes(c)));

/** 任务在分组方式下属于哪一组（和服务端 `_group_of` 同口径） */
export function groupKeyOf(issue: TeamIssue, groupBy: string): string {
  if (groupBy === 'status') return issue.status;
  if (groupBy === 'assignee') return issue.assignee_id ? `${issue.assignee_type}:${issue.assignee_id}` : 'none';
  if (groupBy === 'project') return issue.project_id || 'none';
  const v = issue.properties?.[groupBy.slice('property:'.length)];
  return typeof v === 'string' ? v : 'none';
}

/** 还有没加载进来的尾巴（按组分页看各组，否则看总数） */
const isPartial = (d: IssueListData): boolean =>
  d.groupBy ? Object.entries(d.totals).some(([k, n]) => (d.loaded[k] ?? 0) < n) : d.issues.length < d.total;

const bump = (rec: Record<string, number>, key: string, by: number): Record<string, number> => ({
  ...rec,
  [key]: Math.max(0, (rec[key] ?? 0) + by),
});

export interface IssueChange {
  /** 服务端事件的 `changes`（改了哪些字段）；乐观更新传补丁的键；不给就按「什么都可能变了」 */
  changes?: readonly string[];
  /** 事件 / 响应里的新 revision：缓存里的比它新或一样就整条丢掉。乐观更新不带 */
  revision?: number;
  /** 乐观更新：只改本地显示，不产生任何失效 */
  optimistic?: boolean;
}

/** 改一份列表缓存里的一条任务；返回 `[新数据, 是否要重取]`，没有变化返回 null */
function patchList(d: IssueListData, patch: Partial<TeamIssue> & { id: string }, o: IssueChange): { data: IssueListData; stale: boolean } | null {
  const idx = d.issues.findIndex((i) => i.id === patch.id);
  const changes = o.changes ?? (o.optimistic ? Object.keys(patch) : undefined);
  if (idx < 0) {
    if (o.optimistic) return null;
    const stale = touches(d.joinOn, changes) || (isPartial(d) && (touches(d.sortOn, changes) || (d.groupBy !== null && touches(groupFields(d.groupBy), changes))));
    return stale ? { data: d, stale: true } : null;
  }
  const existing = d.issues[idx];
  if (o.revision !== undefined && existing.revision >= o.revision) return null;
  const next = { ...existing, ...patch } as TeamIssue;
  let stale = false;
  let { totals, loaded } = d;
  if (d.groupBy) {
    const from = groupKeyOf(existing, d.groupBy);
    const to = groupKeyOf(next, d.groupBy);
    if (from !== to) {
      totals = bump(bump(totals, from, -1), to, 1);
      loaded = bump(bump(loaded, from, -1), to, 1);
    }
  }
  // 跨过「隐藏的状态」：隐藏数、各组条数都得服务端重算
  if (d.hide.length && d.hide.includes(existing.status) !== d.hide.includes(next.status)) stale = true;
  let issues = d.issues.map((i, n) => (n === idx ? next : i));
  if (d.byPosition && changes?.includes('position')) issues = [...issues].sort((a, b) => a.position - b.position);
  if (!o.optimistic) {
    if (touches(d.leaveOn, changes) || touches(d.sortOn, changes)) stale = true;
    // 父任务行上的子任务进度（done / total）是列表接口算的，子任务状态 / 换父任务后要重取
    if ((existing.parent_id || next.parent_id) && touches(['status', 'parent_id'], changes)
      && d.issues.some((i) => i.id === existing.parent_id || i.id === next.parent_id)) stale = true;
  }
  return { data: { ...d, issues, totals, loaded }, stale };
}

const groupFields = (groupBy: string): string[] =>
  groupBy === 'status' ? ['status'] : groupBy === 'assignee' ? ASSIGNEE_FIELDS : groupBy === 'project' ? ['project_id'] : ['properties'];

/**
 * 把一条任务的改动应用到这个团队空间的所有任务列表缓存。返回需要失效重取的 query key（乐观更新永远返回空）。
 */
export function applyIssueChange(qc: QueryClient, spaceId: string, patch: Partial<TeamIssue> & { id: string }, o: IssueChange = {}): QueryKey[] {
  const stale: QueryKey[] = [];
  for (const [key, data] of qc.getQueriesData<IssueListData>({ queryKey: issueListKeys.all(spaceId) })) {
    if (!data) continue;
    const refreshBlockers = !o.optimistic && touches(['title', 'status', 'project_id'], o.changes)
      && data.issues.some((issue) => issue.unblock?.issues?.some((blocker) => blocker.issue_id === patch.id));
    const r = patchList(data, patch, o);
    if (r && r.data !== data) qc.setQueryData<IssueListData>(key, r.data);
    if (r?.stale || refreshBlockers) stale.push(key);
  }
  return stale;
}

/**
 * 乐观更新：同步改缓存里的这一条，再作废在路上的重取（写入前发出的重取会带回旧数据把改动冲回去）。
 * 取消重取会把缓存退回那次重取开始前的样子，所以取消完要再改一遍。
 * 不 await 取消：拖拽松手的那一帧就得是新位置，等一轮微任务会闪回旧列。
 * 返回 true 表示有重取被作废了（调用方在写入完成后再失效一次，补回被丢掉的那次重取）。
 */
export function applyOptimisticIssuePatch(qc: QueryClient, spaceId: string, patch: Partial<TeamIssue> & { id: string }): boolean {
  applyIssueChange(qc, spaceId, patch, { optimistic: true });
  const queryKey = issueListKeys.all(spaceId);
  if (qc.isFetching({ queryKey }) === 0) return false;
  void qc.cancelQueries({ queryKey }).then(() => applyIssueChange(qc, spaceId, patch, { optimistic: true }));
  return true;
}

/** 任务被删：从每份缓存里摘掉；不在里面而列表还有没加载的尾巴时，条数拿不准，重取 */
export function removeIssueFromLists(qc: QueryClient, spaceId: string, id: string): QueryKey[] {
  const stale: QueryKey[] = [];
  for (const [key, data] of qc.getQueriesData<IssueListData>({ queryKey: issueListKeys.all(spaceId) })) {
    if (!data) continue;
    const found = data.issues.find((i) => i.id === id);
    if (!found) {
      if (isPartial(data)) stale.push(key);
      continue;
    }
    const k = data.groupBy ? groupKeyOf(found, data.groupBy) : null;
    qc.setQueryData<IssueListData>(key, {
      ...data,
      issues: data.issues.filter((i) => i.id !== id),
      total: Math.max(0, data.total - 1),
      totals: k ? bump(data.totals, k, -1) : data.totals,
      loaded: k ? bump(data.loaded, k, -1) : data.loaded,
    });
  }
  return stale;
}

/** 回滚用：把每份列表缓存取个快照，出错时原样放回去 */
export function snapshotIssueLists(qc: QueryClient, spaceId: string): Array<[QueryKey, IssueListData | undefined]> {
  return qc.getQueriesData<IssueListData>({ queryKey: issueListKeys.all(spaceId) });
}
export function restoreIssueLists(qc: QueryClient, snapshot: Array<[QueryKey, IssueListData | undefined]>): void {
  for (const [key, data] of snapshot) qc.setQueryData(key, data);
}

/** 新建顶层任务：默认顺序下只写入已加载完整且还能容纳新行的组。 */
function insertCreatedIssue(qc: QueryClient, spaceId: string, issue: TeamIssue): QueryKey[] {
  const stale: QueryKey[] = [];
  for (const query of qc.getQueryCache().findAll({ queryKey: issueListKeys.all(spaceId) })) {
    const { queryKey } = query;
    const data = qc.getQueryData<IssueListData>(queryKey);
    if (!data || !data.createPageSize || query.state.fetchStatus !== 'idle' || query.state.isInvalidated) {
      stale.push(queryKey);
      continue;
    }
    if (data.issues.some((i) => i.id === issue.id)) continue;
    const group = data.groupBy ? issue.status : null;
    const total = group ? (data.totals[group] ?? 0) : data.total;
    const loaded = group ? (data.loaded[group] ?? 0) : data.issues.length;
    const limit = (group ? data.depths[group] : undefined) ?? data.createPageSize;
    if (loaded !== total || loaded >= limit || data.hide.includes(issue.status)) {
      stale.push(queryKey);
      continue;
    }
    const issues = [...data.issues];
    // 与服务端 position ASC, created_at DESC, id DESC 一致，保留其余分组现有顺序。
    const before = issues.findIndex((row) => (!group || row.status === group) && (
      row.position > issue.position || (row.position === issue.position && (
        row.created_at < issue.created_at || (row.created_at === issue.created_at && row.id < issue.id)
      ))
    ));
    issues.splice(before === -1 ? issues.length : before, 0, {
      ...issue,
      child_progress: issue.child_progress ?? { total: 0, done: 0 },
    });
    qc.setQueryData<IssueListData>(queryKey, {
      ...data,
      issues,
      total: data.total + 1,
      totals: group ? bump(data.totals, group, 1) : data.totals,
      loaded: group ? bump(data.loaded, group, 1) : data.loaded,
    });
  }
  return stale;
}

/**
 * `issue:*` / `issue_labels:changed` 实时事件 → 列表缓存。返回需要失效重取的 key（实时同步统一 100ms 合并后 invalidate）。
 * - created：默认列表里可确定位置就插入，其他列表由服务端计算
 * - updated：事件带完整任务和 revision，就地改
 * - deleted：摘掉
 * - labels：带 revision 的标签补丁（通常和 updated 同一个 revision，会被丢掉）
 */
export function applyIssueEvent(qc: QueryClient, spaceId: string | null, event: TeamEvent, mayInsert = true): QueryKey[] {
  if (!event.type.startsWith('issue:') && event.type !== 'issue_labels:changed') return [];
  if (!spaceId) return [];
  const all = [issueListKeys.all(spaceId)];
  // 筛选菜单里每项的任务数：打开着才有人在看，没打开的只是标过期
  const facets = issueListKeys.facetsAll(spaceId);
  const p = (event.payload ?? {}) as {
    issue?: TeamIssue;
    issue_id?: string;
    issue_revision?: number;
    changes?: string[];
    labels?: TeamIssue['labels'];
  };
  const stale = ((): QueryKey[] => {
    switch (event.type) {
      case 'issue:created': {
        const issue = p.issue;
        // 子任务会修改列表里父任务的进度，隐藏列、排序或可见性也可能影响结果。
        return mayInsert && issue?.id && !issue.parent_id && !issue.archived_at && issue.status
          && typeof issue.created_at === 'string' && Number.isFinite(issue.position)
          ? insertCreatedIssue(qc, spaceId, issue)
          : all;
      }
      case 'issue:updated':
        if (!p.issue?.id) return all;
        return applyIssueChange(qc, spaceId, p.issue, { changes: p.changes, revision: p.issue_revision ?? p.issue.revision });
      case 'issue:deleted':
        return p.issue_id ? removeIssueFromLists(qc, spaceId, p.issue_id) : all;
      case 'issue_labels:changed':
        if (!p.issue_id || !p.labels) return all;
        return applyIssueChange(qc, spaceId, { id: p.issue_id, labels: p.labels }, { changes: ['labels'], revision: p.issue_revision });
      default:
        return all;
    }
  })();
  // 首次请求还没有可修改的行，后台重取也可能用旧结果覆盖增量。把正在请求的列表交给实时刷新。
  if (stale !== all && event.type !== 'issue:created') {
    for (const query of qc.getQueryCache().findAll({ queryKey: issueListKeys.all(spaceId), fetchStatus: 'fetching' })) {
      if (!stale.includes(query.queryKey)) stale.push(query.queryKey);
    }
  }
  return [...stale, facets];
}
