/**
 * 任务列表数据：`useIssues(spaceId, filters)`，数据在共享缓存 `issueListKeys.list` 里（react-query）。
 * 任务有变化由实时同步（`query/realtime.ts` → `query/issueUpdaters.ts`）原位改缓存，拿不准的才重取，这里不订阅事件。
 * `scope` 给了就走「我的任务」接口（all / assigned / created / involved）。不分组时一次最多 500 条；
 * 给了 `groupBy` 就按组分页（看板每列、列表每组各自滚到底加载更多，组的条数按服务端全量算）。
 */
import { keepPreviousData, queryOptions, useQuery } from '@tanstack/react-query';
import { useCallback, useMemo, useRef, useState } from 'react';

import { qs, teamApi } from '../api';
import { teamQueryClient } from '../query/client';
import { teamTimezone } from '../timezone';
import { applyOptimisticIssuePatch, type IssueListData, listCriteria } from '../query/issueUpdaters';
import { activeRunsOptions, issueListKeys, recentRunsOptions } from '../query/queries';
import { latestFailedRun, type TeamIssue, type TeamRun } from './types';

/** 属性筛选的运算符（照 Multica PropertyFilterOp）：contains 比文本 / 链接，gt…lte 比数字，before / after 比日期 */
export type PropertyFilterOp = 'contains' | 'gt' | 'gte' | 'lt' | 'lte' | 'before' | 'after';
/** 属性筛选的一个候选：字符串是等值（`__none__` = 没填），对象是运算符 */
export type PropertyFilterValue = string | { op: PropertyFilterOp; value: string };

export interface IssueFilters {
  status?: string[];
  status_category?: string[];
  priority?: string[];
  /** `member:<id>` / `employee:<id>` / `squad:<id>` / `none` */
  assignee?: string[];
  assignee_types?: string[];
  creator?: string[];
  /** 项目 id，可含 `none` */
  project?: string[];
  /** 任务所属项目的状态（planned / in_progress / paused / completed / cancelled） */
  project_status?: string[];
  label?: string[];
  /** 父任务 id；`none` 只要顶层 */
  parent_id?: string;
  q?: string;
  /** 自定义属性：属性 id → 候选（同一属性 OR，不同属性 AND） */
  property?: Record<string, PropertyFilterValue[]>;
  /** `YYYY-MM-DD`，含两端；是本地日期，请求时按 {@link teamTimezone} 带上时区 */
  created_from?: string;
  created_to?: string;
  updated_from?: string;
  updated_to?: string;
  /** 只要有数字员工正在运行的（照 Multica：只算 running） */
  working?: boolean;
  /** 没有排队、已派发、运行中或等目录的数字员工运行。 */
  idle?: boolean;
  /** 只要我订阅了的（服务端按订阅表筛，退订的不算） */
  subscribed?: boolean;
  /** 「我的工作」内置视图：分给本人、本人名下员工或本人关联小队。 */
  my_work?: boolean;
  /** 已读状态：`unread` 只要我有未读的，`read` 只要没有的；两个都选 = 不筛（服务端按未读表算） */
  read_state?: string[];
  /** 已归档的：默认不含；include 一起列出，only 只列已归档的 */
  archived?: 'include' | 'only';
  sort?: IssueSort;
  direction?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

export type IssueSort =
  | 'position'
  | 'priority'
  | 'created_at'
  | 'updated_at'
  | 'due_date'
  | 'start_date'
  | 'title'
  | 'status'
  | `property:${string}`;

const NO_RUNS: RunningRun[] = [];
const NO_FAILED_SOURCE: TeamRun[] = [];

export type MyIssuesScope = 'all' | 'assigned' | 'created' | 'involved';

export function issueQuery(filters: IssueFilters, scope?: MyIssuesScope): string {
  const join = (v?: string[]) => (v && v.length ? v.join(',') : undefined);
  const props = Object.entries(filters.property ?? {}).flatMap(([id, values]) =>
    values.map((v) =>
      typeof v === 'string'
        ? `&property=${encodeURIComponent(`${id}:${v}`)}`
        : `&property_op=${encodeURIComponent(`${id}:${v.op}:${v.value}`)}`,
    ),
  );
  const base = qs({
    scope,
    status: join(filters.status),
    status_category: join(filters.status_category),
    priority: join(filters.priority),
    assignee: join(filters.assignee),
    assignee_types: join(filters.assignee_types),
    creator: join(filters.creator),
    project: join(filters.project),
    project_status: join(filters.project_status),
    label: join(filters.label),
    parent_id: filters.parent_id,
    q: filters.q?.trim() || undefined,
    created_from: filters.created_from,
    created_to: filters.created_to,
    updated_from: filters.updated_from,
    updated_to: filters.updated_to,
    // 日期是本地的那一天：带上时区，服务端换成 UTC 时刻再比，东八区早上 8 点前建的任务才不会被漏掉
    tz: filters.created_from || filters.created_to || filters.updated_from || filters.updated_to ? teamTimezone() : undefined,
    working: filters.working || undefined,
    idle: !filters.working && filters.idle || undefined,
    subscribed: filters.subscribed || undefined,
    my_work: filters.my_work || undefined,
    read_state: join(filters.read_state),
    archived: filters.archived,
    sort: filters.sort,
    direction: filters.direction,
    limit: filters.limit ?? 500,
    offset: filters.offset,
  });
  return base + props.join('');
}

/** 筛选菜单每项的任务数：维度 → 选项值 → 条数（没有条数的选项不在里面，按 0 算） */
export type IssueFacets = Record<'status' | 'priority' | 'assignee' | 'creator' | 'project' | 'project_status' | 'label', Record<string, number>>;

const facetsPath = (spaceId: string, filters: IssueFilters, scope: MyIssuesScope | undefined) =>
  `/team/v1/spaces/${spaceId}/issues/facets${issueQuery({ ...filters, sort: undefined, direction: undefined, offset: undefined }, scope)}`;

/**
 * 筛选菜单每项的任务数（服务端 `issues/facets`：每一维去掉自己的条件，其余条件照常）。
 * `enabled` 为 false（菜单没打开）时不请求；任务有变化由实时同步失效，打开着就重取。
 */
export function useIssueFacets(spaceId: string, filters: IssueFilters, scope: MyIssuesScope | undefined, enabled: boolean): IssueFacets | null {
  const path = facetsPath(spaceId, filters, scope);
  const { data } = useQuery(
    {
      queryKey: issueListKeys.facets(spaceId, path),
      queryFn: async () => (await teamApi.get<{ facets: IssueFacets }>(path)).facets,
      enabled: !!spaceId && enabled,
      placeholderData: keepPreviousData,
    },
    teamQueryClient,
  );
  return enabled ? (data ?? null) : null;
}

/** 按组分页时每组每页几条（照 Multica 的 50） */
export const GROUP_PAGE = 50;
/** 服务端一次最多给每组这么多条 */
const GROUP_MAX = 500;
const NO_DEPTHS: Record<string, number> = {};

/** 按组分页的状态：每组全量条数（服务端算）、各组翻到哪、正在翻哪几组 */
export interface GroupPaging {
  /** 这一组的全量条数；服务端没给这一组时为 undefined */
  total: (key: string) => number | undefined;
  hasMore: (key: string) => boolean;
  loading: (key: string) => boolean;
  /** 这一组上一次翻页失败了（底部显示重试，不再自动翻） */
  failed: (key: string) => boolean;
  /** 翻下一页；失败后再调就是重试 */
  loadMore: (key: string) => void;
}

interface ListResponse {
  issues: TeamIssue[];
  total: number;
  groups?: { key: string; total: number }[];
  hidden_total?: number;
  hidden_statuses?: string[];
}

const NO_ISSUES: TeamIssue[] = [];
const NO_STRINGS: string[] = [];

/** 一份任务列表的取数：key 由「路径 + 查询串 + 分组 + 隐藏的状态」决定，筛选 / 排序 / 分组任一变了就是另一份缓存 */
function issueListOptions(spaceId: string, filters: IssueFilters, o: { scope?: MyIssuesScope; groupBy?: string; hidden: string[]; enabled: boolean }) {
  const { scope, groupBy, hidden } = o;
  const query = issueQuery(filters, scope);
  const path = `/team/v1/spaces/${spaceId}/${scope ? 'my-issues' : 'issues'}${query}`;
  // 用请求的实际筛选判断。以后新增筛选参数时，默认仍交给服务端。
  const canInsertCreated = !scope && (!groupBy || groupBy === 'status')
    && [...new URLSearchParams(query)].every(([key, value]) =>
      key === 'limit' || key === 'direction' || (key === 'sort' && value === 'position'));
  const groupQuery = groupBy ? `&${qs({ group_by: groupBy, hidden_status: hidden.join(',') || undefined }).slice(1)}` : '';
  const queryKey = issueListKeys.list(spaceId, `${path}${groupQuery}`);
  return {
    path,
    groupQuery,
    queryKey,
    options: queryOptions({
      queryKey,
      enabled: !!spaceId && o.enabled,
      placeholderData: keepPreviousData,
      queryFn: async (): Promise<IssueListData> => {
        // 重取时翻过页的组各自取到已经翻到的条数（不把翻过的页收回去），其余组只取第一页
        const depths = groupBy ? (teamQueryClient.getQueryData<IssueListData>(queryKey)?.depths ?? NO_DEPTHS) : NO_DEPTHS;
        const limits = Object.entries(depths).map(([k, n]) => `&group_limit=${encodeURIComponent(`${k}:${n}`)}`).join('');
        const res = await teamApi.get<ListResponse>(groupBy ? `${path}${groupQuery}&per_group=${GROUP_PAGE}${limits}` : path);
        const totals = Object.fromEntries((res.groups ?? []).map((g) => [g.key, g.total]));
        return {
          issues: res.issues ?? NO_ISSUES,
          total: res.total ?? 0,
          fetchVersion: Symbol(),
          groupBy: groupBy ?? null,
          totals: groupBy ? totals : {},
          loaded: groupBy ? Object.fromEntries(Object.entries(totals).map(([k, n]) => [k, Math.min(n, depths[k] ?? GROUP_PAGE)])) : {},
          hiddenTotal: res.hidden_total ?? 0,
          hiddenStatuses: res.hidden_statuses ?? NO_STRINGS,
          hide: hidden,
          depths,
          createPageSize: canInsertCreated
            ? groupBy ? GROUP_PAGE : Math.max(1, Math.min(filters.limit ?? 500, 500))
            : undefined,
          ...listCriteria(filters, scope),
        };
      },
    }),
  };
}

export function useIssues(
  spaceId: string,
  filters: IssueFilters,
  options: {
    scope?: MyIssuesScope;
    enabled?: boolean;
    /**
     * 给了就按组分页（照 Multica 看板 / 列表的分组分支）：`status` / `assignee` / `project` / `property:<id>`。
     * 每组先取前 50 条，各组的条数按服务端全量算，`paging.loadMore(组)` 往后翻一页
     */
    groupBy?: string;
    /** 按组分页时不进任何组、只计数的状态（「显示」里隐藏的列） */
    hiddenStatuses?: string[];
  } = {},
): {
  issues: TeamIssue[];
  total: number;
  loading: boolean;
  /** 缓存里还没有这份数据、正在首次取（换筛选时留着上一份的不算）：画骨架，别先出空状态 */
  firstLoad: boolean;
  /** 有数据、正在后台重取（含换筛选时留着上一份的）：标题图标转圈用；首次加载不算 */
  refreshing: boolean;
  /** 取数失败且手上没有可显示的数据：画「加载失败 + 重试」，别当成「没有任务」。后台重取失败但还有数据时为 null，照常显示已有数据 */
  error: string | null;
  /** 作废并重取（批量写完、出错退回时用） */
  refresh: () => void;
  /** 乐观更新：原位改缓存里的这一条，并作废在路上的重取；服务端事件（带 revision）到了再落定 */
  patchLocal: (id: string, patch: Partial<TeamIssue>) => void;
  /** 按组分页时才有 */
  paging: GroupPaging | null;
  /** 按组分页时被隐藏的状态上有几条、是哪几个状态 */
  hidden: { total: number; statuses: string[] };
} {
  const { scope, enabled = true, groupBy } = options;
  const hiddenKey = (options.hiddenStatuses ?? []).join(',');
  const hidden = useMemo(() => (hiddenKey ? hiddenKey.split(',') : NO_STRINGS), [hiddenKey]);
  const { path, groupQuery, queryKey, options: queryOpts } = issueListOptions(spaceId, filters, { scope, groupBy, hidden, enabled });
  const query = useQuery(queryOpts, teamQueryClient);
  const data = query.data;
  const [loadingGroups, setLoadingGroups] = useState<Set<string>>(() => new Set());
  // 翻页失败的组：键里带上缓存键，换了筛选 / 分组自然作废
  const [failedGroups, setFailedGroups] = useState<Set<string>>(() => new Set());
  const failedId = (key: string) => `${JSON.stringify(queryKey)}\0${key}`;
  const keyRef = useRef(queryKey);
  keyRef.current = queryKey;

  const refresh = useCallback(() => {
    void teamQueryClient.invalidateQueries({ queryKey: keyRef.current });
  }, []);
  const patchLocal = useCallback(
    (id: string, patch: Partial<TeamIssue>) => applyOptimisticIssuePatch(teamQueryClient, spaceId, { ...patch, id }),
    [spaceId],
  );

  const loadMore = useCallback(
    (key: string) => {
      const cur = teamQueryClient.getQueryData<IssueListData>(queryKey);
      const offset = cur?.loaded[key] ?? 0;
      if (!cur || !groupBy || loadingGroups.has(key) || offset >= (cur.totals[key] ?? 0)) return;
      setLoadingGroups((s) => new Set(s).add(key));
      setFailedGroups((s) => {
        if (!s.has(failedId(key))) return s;
        const next = new Set(s);
        next.delete(failedId(key));
        return next;
      });
      const base = `/team/v1/spaces/${spaceId}/${scope ? 'my-issues' : 'issues'}`;
      const url = `${base}${issueQuery({ ...filters, limit: GROUP_PAGE, offset }, scope)}${groupQuery}&${qs({ group: key }).slice(1)}`;
      teamApi
        .get<{ issues: TeamIssue[]; total: number }>(url)
        .then((res) => {
          const page = res.issues ?? [];
          teamQueryClient.setQueryData<IssueListData>(queryKey, (d) => {
            // 翻页可能跨过保存后的列表刷新，即使条数和 offset 巧合相同也要丢弃。
            if (!d || d.fetchVersion !== cur.fetchVersion || (d.loaded[key] ?? 0) !== offset) return d;
            const seen = new Set(d.issues.map((i) => i.id));
            return {
              ...d,
              issues: [...d.issues, ...page.filter((i) => !seen.has(i.id))],
              loaded: { ...d.loaded, [key]: offset + page.length },
              totals: { ...d.totals, [key]: res.total ?? d.totals[key] ?? 0 },
              depths: { ...d.depths, [key]: Math.min(GROUP_MAX, Math.max(d.depths[key] ?? GROUP_PAGE, offset + page.length)) },
            };
          });
        })
        .catch(() => {
          const current = teamQueryClient.getQueryData<IssueListData>(queryKey);
          if (current?.fetchVersion === cur.fetchVersion) setFailedGroups((s) => new Set(s).add(failedId(key)));
        })
        .finally(() => {
          setLoadingGroups((s) => {
            const next = new Set(s);
            next.delete(key);
            return next;
          });
        });
    },
    // path 随筛选变；queryKey 已含它
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryKey, path, groupQuery, groupBy, spaceId, scope, filters, loadingGroups],
  );

  const paging = useMemo<GroupPaging | null>(
    () =>
      groupBy && data
        ? {
            total: (key) => data.totals[key],
            hasMore: (key) => (data.loaded[key] ?? 0) < (data.totals[key] ?? 0),
            loading: (key) => loadingGroups.has(key),
            failed: (key) => failedGroups.has(failedId(key)),
            loadMore,
          }
        : null,
    // failedId 只读 queryKey，queryKey 变了 loadMore 也跟着变
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [groupBy, data, loadingGroups, failedGroups, loadMore],
  );

  return {
    issues: data?.issues ?? NO_ISSUES,
    total: data?.total ?? 0,
    loading: query.isPending || query.isPlaceholderData,
    firstLoad: query.isLoading,
    refreshing: query.isFetching && data !== undefined,
    error: query.error && data === undefined ? (query.error instanceof Error ? query.error.message : String(query.error)) : null,
    refresh,
    patchLocal,
    paging,
    hidden: { total: data?.hiddenTotal ?? 0, statuses: data?.hiddenStatuses ?? NO_STRINGS },
  };
}

/**
 * 正在干活的数字员工：任务 id → 在跑的员工名字 / 在跑的运行，外加在跑的员工（去重）。
 * `activityByIssue` 是每条任务上在跑 + 排队的运行（在跑的在前），给「工作中」悬停卡和排队徽标用；
 * 「工作中」筛选 / 计数只看 `byIssue` / `runsByIssue` / `employees`，不含排队的。
 */
/** 正在跑某条任务的数字员工：头像按 id 从字典取，名字只在字典里查不到时兜底 */
export interface WorkingEmployee {
  id: string;
  name: string;
}

export interface WorkingRuns {
  byIssue: Map<string, WorkingEmployee[]>;
  runsByIssue: Map<string, RunningRun[]>;
  activityByIssue: Map<string, RunningRun[]>;
  employees: { id: string; name: string }[];
}

export interface RunningRun {
  id?: string;
  usage_squad_id?: string | null;
  issue_id: string | null;
  employee_id: string;
  employee_name: string;
  status?: string;
  created_at?: string;
  started_at?: string | null;
}

/** 悬停卡里的两种状态：在跑 = 正在工作，排队 / 已派发 = 排队中（延后重试 / 等本地目录的不列） */
export function activityState(run: Pick<RunningRun, 'status'>): 'running' | 'queued' | null {
  if (run.status === undefined || run.status === 'running') return 'running';
  return run.status === 'queued' || run.status === 'dispatched' ? 'queued' : null;
}

/**
 * 团队空间里在跑 / 排队的运行（`status=active`）：`byIssue` 等只算 running（照 Multica，排队 / 已派发不算，
 * 和 `working=true` 筛选同口径），排队的另放 `activityByIssue`。
 * 数据在共享缓存（`runKeys.active`）里，数字员工页、收件箱角标也用同一份；`run:*` / `reset` 由外壳上的实时同步（1s 合并）失效。
 */
export function useWorkingRuns(spaceId: string): WorkingRuns {
  const runs = useQuery(activeRunsOptions(spaceId), teamQueryClient).data ?? NO_RUNS;
  return useMemo(() => {
    const byIssue = new Map<string, WorkingEmployee[]>();
    const runsByIssue = new Map<string, RunningRun[]>();
    const activityByIssue = new Map<string, RunningRun[]>();
    const employees = new Map<string, string>();
    const shown = [...runs].sort((a, b) => Number(activityState(a) === 'queued') - Number(activityState(b) === 'queued'));
    for (const r of shown) {
      const state = activityState(r);
      if (!state) continue;
      if (state === 'running') employees.set(r.employee_id, r.employee_name);
      if (!r.issue_id) continue;
      activityByIssue.set(r.issue_id, [...(activityByIssue.get(r.issue_id) ?? []), r]);
      if (state !== 'running') continue;
      const who = byIssue.get(r.issue_id) ?? [];
      if (!who.some((w) => w.id === r.employee_id)) who.push({ id: r.employee_id, name: r.employee_name });
      byIssue.set(r.issue_id, who);
      runsByIssue.set(r.issue_id, [...(runsByIssue.get(r.issue_id) ?? []), r]);
    }
    return { byIssue, runsByIssue, activityByIssue, employees: [...employees].map(([id, name]) => ({ id, name })) };
  }, [runs]);
}

/**
 * 运行失败的任务（issue_id → 最近一次失败的运行）：取团队空间最近 500 次运行按任务分组，判定和详情页红条一样（latestFailedRun）。
 * 任务页卡片 / 行的「运行失败」、工具栏「运行失败 N」、项目详情的「N 条任务运行失败」都看它。运行换状态时由实时同步失效（`run:message` 不算）。
 */
export function useFailedRuns(spaceId: string): Map<string, TeamRun> {
  const runs = useQuery(recentRunsOptions(spaceId), teamQueryClient).data ?? NO_FAILED_SOURCE;
  return useMemo(() => {
    const byIssue = new Map<string, TeamRun[]>();
    for (const r of runs) if (r.issue_id) byIssue.set(r.issue_id, [...(byIssue.get(r.issue_id) ?? []), r]);
    const failed = new Map<string, TeamRun>();
    for (const [id, list] of byIssue) {
      const run = latestFailedRun(list);
      if (run) failed.set(id, run);
    }
    return failed;
  }, [runs]);
}
