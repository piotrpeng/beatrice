/**
 * Team 共享数据的 key 工厂和 queryOptions（照 Multica 各域 queries.ts 的 key 形状，按 spaceId 分）。
 *
 *   useQuery(memberListOptions(spaceId), teamQueryClient)
 *
 * key 约定：`["workspaces", spaceId, "members" | "employees" | "squads" | …]`、`["issue-statuses", spaceId, "list"]`、
 * `["projects", spaceId, "list"]`、`["pins", spaceId, userId, "list"]`；团队空间列表和未读汇总不分空间
 * （`["workspaces", "list"]`、`["inbox", "unread-summary"]`）。失效由 `realtime.ts` 按事件前缀统一发，hook 里不再自己订阅事件。
 */
import { queryOptions } from '@tanstack/react-query';

import { teamApi } from '../api';
import type { TeamChat } from '../chat/model';
import type { EmployeeRun, SpaceMember, TeamEmployee } from '../employees/types';
import type { TeamLabel, TeamMember, TeamProjectLite as IssueProjectLite, TeamProperty, TeamRun } from '../issues/types';
import type { TeamPinItem } from '../PinnedNav';
import type { SpaceDetail } from '../spaces/useSpace';
import type { TeamSpace } from '../useTeamSpaces';
import type { TeamProject } from '../projects/model';
import type { Squad } from '../squads/squadData';
import type { TeamProjectLite as WorkflowProjectLite, TeamStatus, Workflow } from '../workflows/model';

const base = (spaceId: string) => `/team/v1/spaces/${encodeURIComponent(spaceId)}`;
const array = <T>(value: T[] | null | undefined): T[] => (Array.isArray(value) ? value : []);

/** 项目列表接口一次给全，各处按需要的字段取（选择器只要 id / 标题 / 图标，工作流要负责人和工作流 id） */
export type ProjectRow = TeamProject & IssueProjectLite & WorkflowProjectLite;
/** 在跑 / 排队的运行：任务页角标、工作中筛选、员工负载共用这一份 */
export type ActiveRun = EmployeeRun & { employee_name: string };

export const workspaceKeys = {
  list: () => ['workspaces', 'list'] as const,
  all: (spaceId: string) => ['workspaces', spaceId] as const,
  detail: (spaceId: string) => ['workspaces', spaceId, 'detail'] as const,
  members: (spaceId: string) => ['workspaces', spaceId, 'members'] as const,
  employees: (spaceId: string) => ['workspaces', spaceId, 'employees'] as const,
  squads: (spaceId: string) => ['workspaces', spaceId, 'squads'] as const,
  assigneeFrequency: (spaceId: string) => ['workspaces', spaceId, 'assignee-frequency'] as const,
  shareLinks: (spaceId: string) => ['workspaces', spaceId, 'share-links'] as const,
};
export const issueStatusKeys = {
  all: (spaceId: string) => ['issue-statuses', spaceId] as const,
  list: (spaceId: string) => ['issue-statuses', spaceId, 'list'] as const,
};
export const issueWorkflowKeys = {
  all: (spaceId: string) => ['issue-workflows', spaceId] as const,
  list: (spaceId: string) => ['issue-workflows', spaceId, 'list'] as const,
};
export const projectKeys = {
  all: (spaceId: string) => ['projects', spaceId] as const,
  list: (spaceId: string) => ['projects', spaceId, 'list'] as const,
  members: (spaceId: string, projectId: string) => ['projects', spaceId, 'members', projectId] as const,
  recovery: (spaceId: string) => ['projects', spaceId, 'private-overview'] as const,
  preferences: (spaceId: string) => ['project-list-preferences', spaceId] as const,
};
export const labelKeys = {
  all: (spaceId: string) => ['labels', spaceId] as const,
  list: (spaceId: string) => ['labels', spaceId, 'list'] as const,
};
export const propertyKeys = {
  all: (spaceId: string) => ['properties', spaceId] as const,
  list: (spaceId: string) => ['properties', spaceId, 'list'] as const,
};
export const issueKeys = {
  all: (spaceId: string) => ['issues', spaceId] as const,
  /** 最近更新的 500 条任务各属于哪个项目（项目页的运行信号用） */
  projectMap: (spaceId: string) => ['issues', spaceId, 'project-map'] as const,
  /** 全空间任务的编号、标题、状态、负责人（命令面板本地秒出用） */
  searchCatalog: (spaceId: string) => ['issues', spaceId, 'search-catalog'] as const,
};
export const inboxKeys = {
  /** 跨团队空间的一份：每个空间的待处理数 */
  unreadSummary: () => ['inbox', 'unread-summary'] as const,
};
export const pinKeys = {
  all: (spaceId: string) => ['pins', spaceId] as const,
  list: (spaceId: string, userId: string) => ['pins', spaceId, userId, 'list'] as const,
};
export const chatKeys = {
  all: (spaceId: string) => ['chat', spaceId] as const,
  /** 进行中的对话（主列表）。已归档的单独一份，展开归档视图时才取 */
  sessions: (spaceId: string) => ['chat', spaceId, 'sessions'] as const,
  archived: (spaceId: string) => ['chat', spaceId, 'archived'] as const,
  /** 有一轮没结束的对话 */
  pending: (spaceId: string) => ['chat', spaceId, 'pending'] as const,
  unread: (spaceId: string) => ['chat', spaceId, 'unread'] as const,
  unreadSummary: () => ['chat', 'unread-summary'] as const,
  wakeupsSummary: (spaceId: string) => ['chat', spaceId, 'wakeups-summary'] as const,
};
export const runKeys = {
  all: (spaceId: string) => ['runs', spaceId] as const,
  /** 在跑 + 排队的运行（最多 500） */
  active: (spaceId: string) => ['runs', spaceId, 'active'] as const,
  /** 最近 500 次运行（按任务找最近一次失败） */
  recent: (spaceId: string) => ['runs', spaceId, 'recent'] as const,
  /** 各员工最近的运行（`employeeKeys.runs`） */
  employeeAll: (spaceId: string) => ['runs', spaceId, 'employee'] as const,
};

/** 状态库 / 工作流改得少，5 分钟内不因挂载重取（事件到了照样失效） */
const CATALOG_STALE_MS = 5 * 60 * 1000;

export const statusListOptions = (spaceId: string) =>
  queryOptions({
    queryKey: issueStatusKeys.list(spaceId),
    queryFn: async () => array(await teamApi.get<TeamStatus[]>(`${base(spaceId)}/statuses`)),
    staleTime: CATALOG_STALE_MS,
    enabled: !!spaceId,
  });
export const workflowListOptions = (spaceId: string) =>
  queryOptions({
    queryKey: issueWorkflowKeys.list(spaceId),
    queryFn: async () => array((await teamApi.get<{ workflows: Workflow[] }>(`${base(spaceId)}/workflows`))?.workflows),
    staleTime: CATALOG_STALE_MS,
    enabled: !!spaceId,
  });
export const labelListOptions = (spaceId: string) =>
  queryOptions({
    queryKey: labelKeys.list(spaceId),
    queryFn: async () => array(await teamApi.get<TeamLabel[]>(`${base(spaceId)}/labels`)),
    enabled: !!spaceId,
  });
export const propertyListOptions = (spaceId: string) =>
  queryOptions({
    queryKey: propertyKeys.list(spaceId),
    queryFn: async () => array(await teamApi.get<TeamProperty[]>(`${base(spaceId)}/properties`)),
    enabled: !!spaceId,
  });
/** 成员列表：人和 AI 成员都在，要滤 `kind !== 'ai'` 的自己滤 */
export const memberListOptions = (spaceId: string) =>
  queryOptions({
    queryKey: workspaceKeys.members(spaceId),
    queryFn: async () => array(await teamApi.get<Array<TeamMember & SpaceMember>>(`${base(spaceId)}/members`)),
    enabled: !!spaceId,
  });
/** 数字员工列表（含归档的，要滤归档的自己滤 `archived_at`） */
export const employeeListOptions = (spaceId: string) =>
  queryOptions({
    queryKey: workspaceKeys.employees(spaceId),
    queryFn: async () => array(await teamApi.get<TeamEmployee[]>(`${base(spaceId)}/employees?include_archived=true`)),
    enabled: !!spaceId,
  });
/** 团队字典专用：含归档、含已删除，只用来按 id 查名字 / 头像；选择器、列表一律用 `employeeListOptions`（不含已删除） */
export const employeeDictionaryOptions = (spaceId: string) =>
  queryOptions({
    queryKey: [...workspaceKeys.employees(spaceId), 'dictionary'] as const,
    queryFn: async () => array(await teamApi.get<TeamEmployee[]>(
      `${base(spaceId)}/employees?include_archived=true&include_deleted=true`)),
    enabled: !!spaceId,
  });
export const squadListOptions = (spaceId: string) =>
  queryOptions({
    queryKey: workspaceKeys.squads(spaceId),
    queryFn: async () => array(await teamApi.get<Squad[]>(`${base(spaceId)}/squads`)),
    enabled: !!spaceId,
  });
/** 含已归档小队，小队列表和显示字典共用。归档小队出现在历史任务里时仍按 id 取姓名和头像。 */
export const squadAllListOptions = (spaceId: string) =>
  queryOptions({
    queryKey: [...workspaceKeys.squads(spaceId), 'all'] as const,
    queryFn: async () => array(await teamApi.get<Squad[]>(`${base(spaceId)}/squads?include_archived=true`)),
    enabled: !!spaceId,
  });
export const projectListOptions = (spaceId: string, archived = false) =>
  queryOptions({
    queryKey: archived ? [...projectKeys.all(spaceId), "archived"] as const : projectKeys.list(spaceId),
    queryFn: async ({ signal }) => array(await teamApi.get<ProjectRow[]>(`${base(spaceId)}/projects${archived ? "?archived=true" : ""}`, signal)),
    enabled: !!spaceId,
  });
export const assigneeFrequencyOptions = (spaceId: string) =>
  queryOptions({
    queryKey: workspaceKeys.assigneeFrequency(spaceId),
    queryFn: async () =>
      array(await teamApi.get<Array<{ assignee_type: string; assignee_id: string; frequency: number }>>(`${base(spaceId)}/assignee-frequency`)),
    enabled: !!spaceId,
  });
export const spaceDetailOptions = (spaceId: string) =>
  queryOptions({
    queryKey: workspaceKeys.detail(spaceId),
    queryFn: () => teamApi.get<SpaceDetail>(base(spaceId)),
    enabled: !!spaceId,
  });

export const spaceListOptions = () =>
  queryOptions({
    queryKey: workspaceKeys.list(),
    queryFn: async ({ signal }) => array(await teamApi.get<TeamSpace[]>('/team/v1/spaces', signal)),
  });
export const unreadSummaryOptions = () =>
  queryOptions({
    queryKey: inboxKeys.unreadSummary(),
    queryFn: async ({ signal }) => {
      const summary = await teamApi.get<Record<string, number>>('/team/v1/inbox/unread-summary', signal);
      return summary && typeof summary === 'object' ? summary : {};
    },
  });

export const chatUnreadSummaryOptions = () =>
  queryOptions({
    queryKey: chatKeys.unreadSummary(),
    queryFn: ({ signal }) => teamApi.get<Record<string, number>>('/team/v1/chats/unread-summary', signal),
  });

export const pinListOptions = (spaceId: string, userId: string) =>
  queryOptions({
    queryKey: pinKeys.list(spaceId, userId),
    queryFn: async () => array(await teamApi.get<TeamPinItem[]>(`${base(spaceId)}/pins`)),
    enabled: !!spaceId,
  });

export const activeRunsOptions = (spaceId: string) =>
  queryOptions({
    queryKey: runKeys.active(spaceId),
    queryFn: async () => array(await teamApi.get<ActiveRun[]>(`${base(spaceId)}/runs?status=active&limit=500`)),
    enabled: !!spaceId,
  });
// ponytail: 只看最近 500 次运行，更早失败、之后没再跑过的任务会漏；要全量就让服务端按任务给最近一次运行
export const recentRunsOptions = (spaceId: string) =>
  queryOptions({
    queryKey: runKeys.recent(spaceId),
    queryFn: async () => array(await teamApi.get<TeamRun[]>(`${base(spaceId)}/runs?limit=500`)),
    enabled: !!spaceId,
  });

export const chatListOptions = (spaceId: string) =>
  queryOptions({
    queryKey: chatKeys.sessions(spaceId),
    // 主列表只取进行中的对话；已归档的在展开归档视图时才单独取（见 chatArchivedListOptions）
    queryFn: async () => array(await teamApi.get<TeamChat[]>(`${base(spaceId)}/chats?status=active`)),
    enabled: !!spaceId,
  });
export const chatArchivedListOptions = (spaceId: string) =>
  queryOptions({
    queryKey: chatKeys.archived(spaceId),
    queryFn: async () => array(await teamApi.get<TeamChat[]>(`${base(spaceId)}/chats?status=archived`)),
    enabled: false,
  });
export const chatPendingOptions = (spaceId: string) =>
  queryOptions({
    queryKey: chatKeys.pending(spaceId),
    queryFn: async () =>
      array(await teamApi.get<{ run_id: string; status: string; chat_id: string; awaiting: boolean }[]>(`${base(spaceId)}/chats/pending`)),
    enabled: !!spaceId,
  });
export const chatUnreadOptions = (spaceId: string) =>
  queryOptions({
    queryKey: chatKeys.unread(spaceId),
    queryFn: async () => {
      const v = await teamApi.get<{ count: number; by_chat?: Record<string, number> }>(`${base(spaceId)}/chats/unread-count`);
      return v && typeof v.count === 'number' ? { count: v.count, by_chat: v.by_chat ?? {} } : { count: 0, by_chat: {} };
    },
    enabled: !!spaceId,
  });

export const projectMapOptions = (spaceId: string) =>
  queryOptions({
    queryKey: issueKeys.projectMap(spaceId),
    // ponytail: 只看最近更新的 500 条任务属于哪个项目，更早的任务算不进来；要准就让服务端按项目给计数
    queryFn: async () => {
      const r = await teamApi.get<{ issues: Array<{ id: string; project_id: string | null }> }>(
        `${base(spaceId)}/issues?sort=updated_at&direction=desc&limit=500`,
      );
      return new Map((r?.issues ?? []).flatMap((i) => (i.project_id ? [[i.id, i.project_id] as const] : [])));
    },
    enabled: !!spaceId,
  });

/** 命令面板的任务目录一行（`GET /search/catalog`） */
export interface SearchCatalogIssue {
  id: string;
  identifier: string;
  number: number;
  title: string;
  status_category: string | null;
  assignee_type: string | null;
  assignee_id: string | null;
}

export const searchCatalogOptions = (spaceId: string) =>
  queryOptions({
    queryKey: issueKeys.searchCatalog(spaceId),
    queryFn: async ({ signal }) => array((await teamApi.get<{ issues: SearchCatalogIssue[] }>(`${base(spaceId)}/search/catalog`, signal))?.issues),
    // 任务一有实时事件就失效；这里只防没事件时反复重取
    staleTime: CATALOG_STALE_MS,
    enabled: !!spaceId,
  });

/**
 * 任务列表 / 看板 / 泳道 / 表格 / 我的任务 / 筛选计数的 key（照 Multica issueKeys.list）。
 * `shape` 是「接口路径 + 查询串 + 分组 + 隐藏的状态」拼成的串：筛选、排序、分组任一变了就是另一份缓存。
 * 都挂在 `issueKeys.all` 之下，实时同步按这个前缀逐份原位改（见 `issueUpdaters.ts`）。
 */
export const issueListKeys = {
  all: (spaceId: string) => ['issues', spaceId, 'list'] as const,
  list: (spaceId: string, shape: string) => ['issues', spaceId, 'list', shape] as const,
  facets: (spaceId: string, shape: string) => ['issues', spaceId, 'facets', shape] as const,
  facetsAll: (spaceId: string) => ['issues', spaceId, 'facets'] as const,
};

/**
 * 收件箱列表的 key。都挂在 `all(spaceId)` 之下：收件箱主列表、已归档分页（按服务端筛选串分份）、已归档筛选计数、
 * 深链接单查的一组。`inbox:` 事件整个前缀失效，`issue:` / `goal:` 只失效有行指向它的那几份（见 `realtime.ts`），本地改完（已读、归档）也失效整个前缀。
 */
export const inboxListKeys = {
  all: (spaceId: string) => ['inbox', spaceId] as const,
  main: (spaceId: string, query = '') => ['inbox', spaceId, 'main', query] as const,
  mainPrefix: (spaceId: string) => ['inbox', spaceId, 'main'] as const,
  activeFacets: (spaceId: string, query: string) => ['inbox', spaceId, 'active-facets', query] as const,
  activeGroup: (spaceId: string, groupKey: string) => ['inbox', spaceId, 'active-group', groupKey] as const,
  snoozed: (spaceId: string) => ['inbox', spaceId, 'snoozed'] as const,
  archived: (spaceId: string, query: string) => ['inbox', spaceId, 'archived', query] as const,
  facets: (spaceId: string, query: string) => ['inbox', spaceId, 'facets', query] as const,
  group: (spaceId: string, groupKey: string) => ['inbox', spaceId, 'group', groupKey] as const,
};
