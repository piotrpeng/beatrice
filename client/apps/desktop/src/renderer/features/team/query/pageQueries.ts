/**
 * 各功能页的 key 工厂和 queryOptions（Skills / MCP / 模板 / 设置页 / 自动化 / 小队 / 目标 / 用量 / 员工详情 / 项目详情…）。
 * 形状照 Multica：`["workspaces", spaceId, "skills", "detail", id]`；挂在 `workspaceKeys.employees|squads` 之下的（员工详情、小队详情）
 * 随外壳规则的前缀失效一起刷新，不另写事件。失效规则在 `pageRealtime.ts`，页面里不再自己订阅事件。
 *
 * 没有事件可依赖的（员工工位上的本地 Skill / 本地 MCP、成员候选）`staleTime: 0`：挂载时先显示缓存、同时重取。
 */
import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query';

import { decodeTeamError, qs, teamApi } from '../api';
import type { Autopilot, AutopilotDelivery, AutopilotRun } from '../autopilots/autopilotData';
import type { GoalDetail, MergeProtection, TeamGoal } from '../goals/model';
import type { SavedView } from '../issue-views/SavedViews';
import type { WakeupSummary } from '../wakeups/WakeupCardCue';
import { childDonePath, spaceChildDonePath, wakeupPath, wakeupsPath, type Inventory, type SpaceChildDone, type SystemChildDone, type Wakeup, type WakeupRunRow, type WakeupScope } from '../wakeups/model';
import type { TeamProject, TeamProjectResource } from '../projects/model';
import type { TeamIssue, TeamRun } from '../issues/types';
import type { ActivityRow } from '../employees/activity';
import { revisionApi } from '../employees/revisions';
import { workspaceKeys } from './queries';
import { employeeApi, type EmployeeRun, type TeamEmployee } from '../employees/types';
import type { DailyUsage, EmployeeUsage, EmployeeUsageDetail, FailedRunsPage, FailureByEmployee, FailureDaily } from '../usage/model';
import type { SquadUsage } from '../usage/model';
import { viewerTz } from '../usage/model';
import type { Squad, SquadMember, SquadMemberStatus } from '../squads/squadData';
import { mcpApi } from '../mcp/mcp';
import type { EmployeeSkill, LocalSkill, SkillVersion, SkillVersionDetail, TeamSkill, TeamSkillDetail } from '../skills/skills';
import type { QuickAction } from '../quick-actions/model';
import type { InstallRecord, TeamTemplate } from '../templates/model';
import type { VcsConnection } from '../vcs/types';
import type { ChannelGroupsPage, ChannelInstallation, ChannelsConfig } from '../channels/model';
import type { TeamProperty } from '../issues/types';

const base = (spaceId: string) => `/team/v1/spaces/${encodeURIComponent(spaceId)}`;
const array = <T>(value: T[] | null | undefined): T[] => (Array.isArray(value) ? value : []);

export const projectFileKeys = {
  all: (resourceId: string) => ['project-files', resourceId] as const,
  list: (resourceId: string, path: string) => [...projectFileKeys.all(resourceId), path] as const,
  blobSizes: (resourceId: string) => [...projectFileKeys.all(resourceId), 'git', 'sizes'] as const,
  fetchBlobSizes: (resourceId: string, path: string, listingUpdatedAt: number) =>
    [...projectFileKeys.blobSizes(resourceId), path, listingUpdatedAt] as const,
};

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

export const skillKeys = {
  all: (spaceId: string) => ['workspaces', spaceId, 'skills'] as const,
  list: (spaceId: string) => ['workspaces', spaceId, 'skills', 'list'] as const,
  detail: (spaceId: string, skillId: string) => ['workspaces', spaceId, 'skills', 'detail', skillId] as const,
  versions: (spaceId: string, skillId: string) => ['workspaces', spaceId, 'skills', 'versions', skillId] as const,
  detailAll: (spaceId: string) => ['workspaces', spaceId, 'skills', 'detail'] as const,
  /** 某名员工挂的 Skill */
  employee: (spaceId: string, employeeId: string) => ['workspaces', spaceId, 'skills', 'employee', employeeId] as const,
  employeeAll: (spaceId: string) => ['workspaces', spaceId, 'skills', 'employee'] as const,
  /** 员工工位上自带的 Skill：没有事件，每次进来重取 */
  local: (spaceId: string, employeeId: string) => ['workspaces', spaceId, 'local-skills', employeeId] as const,
  /** 某一版的内容，写下就不变，不挂在会被事件失效的前缀下 */
  versionDetail: (spaceId: string, skillId: string, version: number | null) => ['skill-versions', spaceId, skillId, version] as const,
};

export const skillListOptions = (spaceId: string) =>
  queryOptions({
    queryKey: skillKeys.list(spaceId),
    queryFn: async () => array(await teamApi.get<TeamSkill[]>(`${base(spaceId)}/skills`)),
    enabled: !!spaceId,
  });
export const skillDetailOptions = (spaceId: string, skillId: string) =>
  queryOptions({
    queryKey: skillKeys.detail(spaceId, skillId),
    queryFn: () => teamApi.get<TeamSkillDetail>(`/team/v1/skills/${encodeURIComponent(skillId)}`),
    enabled: !!skillId,
    retry: false,
  });
export const skillVersionsOptions = (spaceId: string, skillId: string, enabled: boolean) =>
  queryOptions({
    queryKey: skillKeys.versions(spaceId, skillId),
    queryFn: async () => array(await teamApi.get<SkillVersion[]>(`/team/v1/skills/${encodeURIComponent(skillId)}/versions`)),
    enabled: enabled && !!skillId,
  });
export const skillVersionDetailOptions = (spaceId: string, skillId: string, version: number | null) =>
  queryOptions({
    queryKey: skillKeys.versionDetail(spaceId, skillId, version),
    queryFn: () => teamApi.get<SkillVersionDetail>(`/team/v1/skills/${encodeURIComponent(skillId)}/versions/${version}`),
    enabled: !!skillId && version !== null,
    retry: false,
  });
export const employeeSkillsOptions = (spaceId: string, employeeId: string) =>
  queryOptions({
    queryKey: skillKeys.employee(spaceId, employeeId),
    queryFn: async () => array(await teamApi.get<EmployeeSkill[]>(`/team/v1/employees/${encodeURIComponent(employeeId)}/skills`)),
    enabled: !!employeeId,
  });
export const localSkillsOptions = (spaceId: string, employeeId: string) =>
  queryOptions({
    queryKey: skillKeys.local(spaceId, employeeId),
    queryFn: async () => array(await teamApi.get<LocalSkill[]>(`/team/v1/employees/${encodeURIComponent(employeeId)}/local-skills`)),
    staleTime: 0,
  });

// ---------------------------------------------------------------------------
// MCP
// ---------------------------------------------------------------------------

export const mcpKeys = {
  all: (spaceId: string) => ['workspaces', spaceId, 'mcp-servers'] as const,
  library: (spaceId: string) => ['workspaces', spaceId, 'mcp-servers', 'list'] as const,
  assigned: (spaceId: string, employeeId: string) => ['workspaces', spaceId, 'mcp-servers', 'assigned', employeeId] as const,
  local: (spaceId: string, employeeId: string) => ['workspaces', spaceId, 'mcp-servers', 'local', employeeId] as const,
};
// ponytail: MCP 库和员工挂载服务端没发实时事件，所以 staleTime 0——进页面先显示缓存、同时重取；别人改了要等下次进页才看到
export const mcpLibraryOptions = (spaceId: string) =>
  queryOptions({
    queryKey: mcpKeys.library(spaceId),
    queryFn: async () => array(await mcpApi.library(spaceId)),
    enabled: !!spaceId,
    staleTime: 0,
  });
export const mcpAssignedOptions = (spaceId: string, employeeId: string) =>
  queryOptions({
    queryKey: mcpKeys.assigned(spaceId, employeeId),
    queryFn: async () => array(await mcpApi.assigned(employeeId)),
    enabled: !!employeeId,
    staleTime: 0,
  });
export const mcpLocalOptions = (spaceId: string, employeeId: string) =>
  queryOptions({
    queryKey: mcpKeys.local(spaceId, employeeId),
    queryFn: async () => array(await mcpApi.local(employeeId)),
    enabled: !!employeeId,
    staleTime: 0,
  });

// ---------------------------------------------------------------------------
// 模板、标签（按资源类型）、属性（含归档）、通知偏好、成员候选
// ---------------------------------------------------------------------------

export const templateKeys = {
  all: () => ['templates'] as const,
  list: () => ['templates', 'list'] as const,
  detail: (id: string) => ['templates', 'detail', id] as const,
  installs: (spaceId: string) => ['templates', 'installs', spaceId] as const,
};
export const templateListOptions = () =>
  queryOptions({
    queryKey: templateKeys.list(),
    queryFn: async () => array(await teamApi.get<TeamTemplate[]>('/team/v1/templates')),
    // 模板库是公司级的全局 key，事件只推给来源空间：每次打开都重取，别的空间改了才看得到
    staleTime: 0,
  });
/** 模板详情（带快照 content）；发布新版本发 `template:updated`，和撤回一样由 `template:` 前缀失效 */
export const templateDetailOptions = (id: string) =>
  queryOptions({
    queryKey: templateKeys.detail(id),
    queryFn: () => teamApi.get<TeamTemplate>(`/team/v1/templates/${encodeURIComponent(id)}`),
    enabled: !!id,
  });
/** 本团队空间的模板安装记录（每项现在还在不在）；`template:installed|install_undone` 发到本空间 */
export const templateInstallsOptions = (spaceId: string) =>
  queryOptions({
    queryKey: templateKeys.installs(spaceId),
    queryFn: async () =>
      array(await teamApi.get<InstallRecord[]>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/template-installs`)),
    enabled: !!spaceId,
    // 每项「还在不在」随别处的删除、归档变，打开就重取
    staleTime: 0,
  });

export interface LabelRow {
  id: string;
  name: string;
  color: string;
  description: string;
  updated_at: string;
  usage_count?: number;
}
/** 挂在 `labelKeys.list` 之下，`label:` 事件的前缀失效一起带上 */
export const typedLabelListOptions = (spaceId: string, type: 'issue' | 'skill') =>
  queryOptions({
    queryKey: ['labels', spaceId, 'list', type] as const,
    queryFn: async () => array(await teamApi.get<LabelRow[]>(`${base(spaceId)}/labels?resource_type=${type}`)),
    enabled: !!spaceId,
  });
export const propertyAllOptions = (spaceId: string) =>
  queryOptions({
    queryKey: ['properties', spaceId, 'list', 'with-archived'] as const,
    queryFn: async () => array(await teamApi.get<TeamProperty[]>(`${base(spaceId)}/properties?include_archived=true`)),
    enabled: !!spaceId,
  });

export type NotificationPrefs = Partial<Record<string, 'all' | 'muted' | 'key_updates'>>;
export const notificationPrefsOptions = (spaceId: string) =>
  queryOptions({
    queryKey: ['workspaces', spaceId, 'notification-preferences'] as const,
    queryFn: async ({ signal }) => (await teamApi.get<{ preferences?: NotificationPrefs }>(`${base(spaceId)}/notification-preferences`, signal))?.preferences ?? {},
    enabled: !!spaceId,
  });

export const memberCandidateOptions = (spaceId: string, q: string) =>
  infiniteQueryOptions({
    queryKey: ['workspaces', spaceId, 'members', 'candidates', q] as const,
    initialPageParam: '',
    queryFn: async ({ pageParam }) => {
      const params = new URLSearchParams({ q, after: pageParam });
      const items = array(await teamApi.get<Candidate[]>(`${base(spaceId)}/candidates?${params}`));
      return { items, next: items.at(-1)?.username };
    },
    getNextPageParam: (page) => page.next,
    enabled: !!spaceId,
    staleTime: 0,
  });
export interface Candidate {
  user_id: string;
  username: string;
  display_name: string;
  avatar?: string;
}

/** 团队空间分享链接（owner/admin）；一个空间同时只有一条有效链接 */
export interface ShareLink {
  id: string;
  code: string;
  /** 给人转发的完整地址 */
  url: string;
  role: 'admin' | 'member';
  expires_at: string | null;
  use_count: number;
  created_at: string;
}
export const shareLinkListOptions = (spaceId: string) =>
  queryOptions({
    queryKey: workspaceKeys.shareLinks(spaceId),
    queryFn: async () => array(await teamApi.get<ShareLink[]>(`${base(spaceId)}/share-links`)),
    enabled: !!spaceId,
  });

// ---------------------------------------------------------------------------
// 代码托管（GitLab 连接）、快捷操作
// ---------------------------------------------------------------------------

export const vcsKeys = {
  all: (spaceId: string) => ['workspaces', spaceId, 'vcs'] as const,
  connections: (spaceId: string) => ['workspaces', spaceId, 'vcs', 'connections'] as const,
};
export const vcsConnectionsOptions = (spaceId: string) =>
  queryOptions({
    queryKey: vcsKeys.connections(spaceId),
    queryFn: async () => array(await teamApi.get<VcsConnection[]>(`${base(spaceId)}/vcs/connections`)),
    enabled: !!spaceId,
  });
export const channelKeys = {
  /** 账号级：管理端开了哪些平台，不分团队空间；每次挂载都重取，管理员刚打开、关掉就能跟上 */
  config: () => ['team', 'channels', 'config'] as const,
  all: (spaceId: string) => ['workspaces', spaceId, 'channels'] as const,
  space: (spaceId: string) => ['workspaces', spaceId, 'channels', 'space'] as const,
  employee: (spaceId: string, employeeId: string) => ['workspaces', spaceId, 'channels', 'employee', employeeId] as const,
  groups: (spaceId: string, installationId: string) => ['workspaces', spaceId, 'channels', 'groups', installationId] as const,
  inactiveGroups: (spaceId: string, installationId: string) =>
    ['workspaces', spaceId, 'channels', 'groups', installationId, 'inactive'] as const,
};
const groupsPath = (installationId: string) => `/team/v1/channels/${encodeURIComponent(installationId)}/groups`;
/** 活跃的钉钉群（最近 90 天有人 @ 过） */
export const channelGroupsOptions = (spaceId: string, installationId: string) =>
  queryOptions({
    queryKey: channelKeys.groups(spaceId, installationId),
    queryFn: () => teamApi.get<ChannelGroupsPage>(groupsPath(installationId)),
    enabled: !!spaceId && !!installationId,
  });
/** 长期没活跃的钉钉群：展开时才分页取，每页 20 个 */
export const inactiveChannelGroupsOptions = (spaceId: string, installationId: string, enabled: boolean) =>
  infiniteQueryOptions({
    queryKey: channelKeys.inactiveGroups(spaceId, installationId),
    queryFn: ({ pageParam }) =>
      teamApi.get<ChannelGroupsPage>(`${groupsPath(installationId)}?activity=inactive&limit=20&offset=${pageParam}`),
    initialPageParam: 0,
    getNextPageParam: (last: ChannelGroupsPage) => last.next_offset ?? undefined,
    enabled: enabled && !!spaceId && !!installationId,
  });
export const channelConfigOptions = () =>
  queryOptions({
    queryKey: channelKeys.config(),
    queryFn: () => teamApi.get<ChannelsConfig>('/team/v1/channels/config'),
    staleTime: 0,
  });
export const spaceChannelsOptions = (spaceId: string, enabled = true) =>
  queryOptions({
    queryKey: channelKeys.space(spaceId),
    queryFn: async () => array(await teamApi.get<ChannelInstallation[]>(`${base(spaceId)}/channels`)),
    enabled: !!spaceId && enabled,
  });
export const employeeChannelsOptions = (spaceId: string, employeeId: string, enabled = true) =>
  queryOptions({
    queryKey: channelKeys.employee(spaceId, employeeId),
    queryFn: async () =>
      array(await teamApi.get<ChannelInstallation[]>(`/team/v1/employees/${encodeURIComponent(employeeId)}/channels`)),
    enabled: !!spaceId && !!employeeId && enabled,
  });
export const quickActionKeys = {
  all: (spaceId: string) => ['workspaces', spaceId, 'quick-actions'] as const,
  list: (spaceId: string, includeArchived: boolean) => ['workspaces', spaceId, 'quick-actions', 'list', includeArchived] as const,
};
export const quickActionListOptions = (spaceId: string, includeArchived: boolean) =>
  queryOptions({
    queryKey: quickActionKeys.list(spaceId, includeArchived),
    queryFn: async () =>
      array(await teamApi.get<QuickAction[]>(`${base(spaceId)}/quick-actions${qs({ include_archived: includeArchived || undefined })}`)),
    enabled: !!spaceId,
  });

// ---------------------------------------------------------------------------
// 自动化
// ---------------------------------------------------------------------------

export const autopilotKeys = {
  all: (spaceId: string) => ['workspaces', spaceId, 'autopilots'] as const,
  list: (spaceId: string) => ['workspaces', spaceId, 'autopilots', 'list'] as const,
  detail: (spaceId: string, id: string) => ['workspaces', spaceId, 'autopilots', 'detail', id] as const,
  runs: (spaceId: string, id: string) => ['workspaces', spaceId, 'autopilots', 'runs', id] as const,
  delivery: (spaceId: string, id: string, runId: string) => ['workspaces', spaceId, 'autopilots', 'delivery', id, runId] as const,
};
export const autopilotListOptions = (spaceId: string) =>
  queryOptions({
    queryKey: autopilotKeys.list(spaceId),
    queryFn: async () => array(await teamApi.get<Autopilot[]>(`${base(spaceId)}/autopilots`)),
    enabled: !!spaceId,
  });
/** 404 / 403 是「没有或没权限」，重试没用 */
const retryUnlessGone = (count: number, error: unknown) => {
  const status = decodeTeamError(error).status;
  return status !== 404 && status !== 403 && count < 1;
};
export const autopilotDetailOptions = (spaceId: string, id: string) =>
  queryOptions({
    queryKey: autopilotKeys.detail(spaceId, id),
    queryFn: () => teamApi.get<Autopilot>(`/team/v1/autopilots/${encodeURIComponent(id)}`),
    enabled: !!spaceId && !!id,
    retry: retryUnlessGone,
  });
export const autopilotRunsOptions = (spaceId: string, id: string) =>
  queryOptions({
    queryKey: autopilotKeys.runs(spaceId, id),
    queryFn: async () => array(await teamApi.get<AutopilotRun[]>(`/team/v1/autopilots/${encodeURIComponent(id)}/runs`)),
    enabled: !!spaceId && !!id,
  });
export const autopilotDeliveryOptions = (spaceId: string, id: string, runId: string) =>
  queryOptions({
    queryKey: autopilotKeys.delivery(spaceId, id, runId),
    queryFn: () => teamApi.get<AutopilotDelivery>(`/team/v1/autopilots/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}`),
    enabled: !!spaceId && !!id && !!runId,
  });

// ---------------------------------------------------------------------------
// 小队（挂在外壳的 `workspaceKeys.squads` 之下，`squad:` 事件一起失效）
// ---------------------------------------------------------------------------

export const squadKeys = {
  all: (spaceId: string) => ['workspaces', spaceId, 'squads'] as const,
  detail: (spaceId: string, id: string) => ['workspaces', spaceId, 'squads', 'detail', id] as const,
  members: (spaceId: string, id: string) => ['workspaces', spaceId, 'squads', 'members', id] as const,
  /** 成员此刻忙不忙：跟着 run / employee 事件变 */
  status: (spaceId: string, id: string) => ['workspaces', spaceId, 'squads', 'status', id] as const,
  statusAll: (spaceId: string) => ['workspaces', spaceId, 'squads', 'status'] as const,
  /** 「最近工作」：派给小队的任务，跟着 issue 事件变 */
  work: (spaceId: string, id: string) => ['workspaces', spaceId, 'squads', 'work', id] as const,
  workAll: (spaceId: string) => ['workspaces', spaceId, 'squads', 'work'] as const,
};
export const squadDetailOptions = (spaceId: string, id: string) =>
  queryOptions({
    queryKey: squadKeys.detail(spaceId, id),
    queryFn: () => teamApi.get<Squad>(`/team/v1/squads/${encodeURIComponent(id)}`),
    enabled: !!spaceId && !!id,
    retry: retryUnlessGone,
  });
export const squadMembersOptions = (spaceId: string, id: string) =>
  queryOptions({
    queryKey: squadKeys.members(spaceId, id),
    queryFn: async () => array(await teamApi.get<SquadMember[]>(`/team/v1/squads/${encodeURIComponent(id)}/members`)),
    enabled: !!spaceId && !!id,
  });
/** 详情页「最近工作」只列这么多条，更多的点「查看全部」 */
export const SQUAD_RECENT_WORK = 8;
export const squadWorkOptions = (spaceId: string, id: string) =>
  queryOptions({
    queryKey: squadKeys.work(spaceId, id),
    queryFn: async () => {
      const q = qs({ assignee: `squad:${id}`, sort: 'updated_at', direction: 'desc', limit: SQUAD_RECENT_WORK + 1 });
      const page = await teamApi.get<{ issues: TeamIssue[] }>(`${base(spaceId)}/issues${q}`);
      return array(page?.issues);
    },
    enabled: !!spaceId && !!id,
  });
export const squadStatusOptions = (spaceId: string, id: string) =>
  queryOptions({
    queryKey: squadKeys.status(spaceId, id),
    queryFn: async () => array(await teamApi.get<SquadMemberStatus[]>(`/team/v1/squads/${encodeURIComponent(id)}/members/status`)),
    enabled: !!spaceId && !!id,
  });

// ---------------------------------------------------------------------------
// 目标
// ---------------------------------------------------------------------------

export const goalKeys = {
  all: (spaceId: string) => ['workspaces', spaceId, 'goals'] as const,
  /** query 是已经拼好的查询串（项目页只看自己项目的目标） */
  list: (spaceId: string, query: string) => ['workspaces', spaceId, 'goals', 'list', query] as const,
  detail: (spaceId: string, id: string) => ['workspaces', spaceId, 'goals', 'detail', id] as const,
  detailAll: (spaceId: string) => ['workspaces', spaceId, 'goals', 'detail'] as const,
  /** 挂在详情下：详情失效时一起重取 */
  runs: (spaceId: string, id: string) => ['workspaces', spaceId, 'goals', 'detail', id, 'runs'] as const,
  /** 现查 GitLab，慢：不挂在 goalKeys.all 下，目标事件不会触发重查 */
  mergeProtection: (spaceId: string, id: string) => ['workspaces', spaceId, 'goal-merge-protection', id] as const,
};
export const goalMergeProtectionOptions = (spaceId: string, id: string, enabled: boolean) =>
  queryOptions({
    queryKey: goalKeys.mergeProtection(spaceId, id),
    queryFn: async () => array(await teamApi.get<MergeProtection[]>(`/team/v1/goals/${encodeURIComponent(id)}/merge-protection`)),
    enabled: enabled && !!spaceId && !!id,
    staleTime: 5 * 60_000,
  });
export const goalListOptions = (spaceId: string, query: string) =>
  queryOptions({
    queryKey: goalKeys.list(spaceId, query),
    queryFn: async () => array(await teamApi.get<TeamGoal[]>(`${base(spaceId)}/goals${query}`)),
    enabled: !!spaceId,
  });
export const goalDetailOptions = (spaceId: string, id: string) =>
  queryOptions({
    queryKey: goalKeys.detail(spaceId, id),
    queryFn: () => teamApi.get<GoalDetail>(`/team/v1/goals/${encodeURIComponent(id)}`),
    enabled: !!spaceId && !!id,
    retry: retryUnlessGone,
  });
/** 目标用量算进去的全部运行（右栏迷你柱和「运行记录」弹窗、「进展」里每一轮的运行、任务行的「运行中」） */
export const goalRunsOptions = (spaceId: string, id: string) =>
  queryOptions({
    queryKey: goalKeys.runs(spaceId, id),
    queryFn: async () => array(await teamApi.get<TeamRun[]>(`/team/v1/goals/${encodeURIComponent(id)}/runs`)),
    enabled: !!spaceId && !!id,
  });

// ---------------------------------------------------------------------------
// 用量 / 额度
// ---------------------------------------------------------------------------

export const usageKeys = {
  /** 空间用量页，days / projectId 在 key 里 */
  page: (spaceId: string, days: number, projectId: string) => ['workspaces', spaceId, 'usage', 'page', days, projectId] as const,
  pageAll: (spaceId: string) => ['workspaces', spaceId, 'usage', 'page'] as const,
  employee: (spaceId: string, employeeId: string, days: string) => ['workspaces', spaceId, 'usage', 'employee', employeeId, days] as const,
  /** 某名员工名下的全部窗口（运行结束时整体失效） */
  employeeAll: (spaceId: string, employeeId: string) => ['workspaces', spaceId, 'usage', 'employee', employeeId] as const,
};

export interface UsagePageData {
  days: number;
  projectId: string;
  daily: DailyUsage[];
  byEmployee: EmployeeUsage[];
  bySquad: SquadUsage[];
  failuresDaily: FailureDaily[];
  failuresByEmployee: FailureByEmployee[];
  failedRuns: FailedRunsPage;
}
const NO_RUNS: FailedRunsPage = { runs: [], hidden: [] };

export const usagePageOptions = (spaceId: string, days: number, projectId: string) =>
  queryOptions({
    queryKey: usageKeys.page(spaceId, days, projectId),
    queryFn: async (): Promise<UsagePageData> => {
      // 一次请求拿齐五张图：服务端窗口内的运行只读一遍
      const page = await teamApi.get<{
        daily: DailyUsage[]; by_employee: EmployeeUsage[]; by_squad: SquadUsage[]; failures_daily: FailureDaily[];
        failures_by_employee: FailureByEmployee[]; failed_runs: FailedRunsPage;
      }>(`${base(spaceId)}/usage/overview${qs({ days, project_id: projectId || undefined, tz: viewerTz() })}`);
      const runs = page?.failed_runs;
      return {
        days,
        projectId,
        daily: array(page?.daily), byEmployee: array(page?.by_employee), bySquad: array(page?.by_squad), failuresDaily: array(page?.failures_daily),
        failuresByEmployee: array(page?.failures_by_employee),
        failedRuns: runs && Array.isArray(runs.runs) ? { runs: runs.runs, hidden: array(runs.hidden) } : NO_RUNS,
      };
    },
    enabled: !!spaceId,
    // 用量按项目 / 员工名聚合，改名等不发运行事件：每次进来先显示缓存、同时重取
    staleTime: 0,
    // 切同一个空间的时间范围 / 项目时先留着上一份。
    placeholderData: (prev, query) => query?.queryKey[1] === spaceId ? prev : undefined,
  });

export const employeeUsageOptions = (spaceId: string, employeeId: string, days: string) =>
  queryOptions({
    queryKey: usageKeys.employee(spaceId, employeeId, days),
    queryFn: () => teamApi.get<EmployeeUsageDetail>(`/team/v1/employees/${encodeURIComponent(employeeId)}/usage${qs({ days, tz: viewerTz() })}`),
    enabled: !!employeeId,
  });

// ---------------------------------------------------------------------------
// 员工详情 / 运行 / 修改记录 / 列表统计
// ---------------------------------------------------------------------------

export const employeeKeys = {
  /** 挂在 `workspaceKeys.employees` 之下：员工 / 运行事件的前缀失效连带刷新 */
  detail: (spaceId: string, id: string) => ['workspaces', spaceId, 'employees', 'detail', id] as const,
  detailAll: (spaceId: string) => ['workspaces', spaceId, 'employees', 'detail'] as const,
  /** 这名员工最近的运行；挂在 `runKeys.employeeAll` 之下，运行事件连带刷新 */
  runs: (spaceId: string, id: string) => ['runs', spaceId, 'employee', id] as const,
  /** 修改记录单独一族：员工状态翻来翻去不该重拉它 */
  revisions: (spaceId: string, id: string) => ['workspaces', spaceId, 'employee-revisions', id] as const,
  revisionsAll: (spaceId: string) => ['workspaces', spaceId, 'employee-revisions'] as const,
  statsAll: (spaceId: string) => ['workspaces', spaceId, 'employee-stats'] as const,
  activity: (spaceId: string, days: number) => ['workspaces', spaceId, 'employee-stats', 'activity', days] as const,
  runCounts: (spaceId: string) => ['workspaces', spaceId, 'employee-stats', 'run-counts'] as const,
};

export const employeeDetailOptions = (spaceId: string, id: string) =>
  queryOptions({
    queryKey: employeeKeys.detail(spaceId, id),
    queryFn: () => employeeApi.get(id) as Promise<TeamEmployee>,
    enabled: !!id,
    retry: retryUnlessGone,
  });
export const employeeRunsOptions = (spaceId: string, id: string) =>
  queryOptions({
    queryKey: employeeKeys.runs(spaceId, id),
    queryFn: async () => array(await employeeApi.runs(spaceId, id)) as EmployeeRun[],
    enabled: !!spaceId && !!id,
  });
export const employeeRevisionsOptions = (spaceId: string, id: string) =>
  infiniteQueryOptions({
    queryKey: employeeKeys.revisions(spaceId, id),
    queryFn: ({ pageParam }) => revisionApi.list(id, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
    enabled: !!id,
  });
export const EMPLOYEE_ACTIVITY_DAYS = 30;
export const employeeActivityOptions = (spaceId: string) =>
  queryOptions({
    queryKey: employeeKeys.activity(spaceId, EMPLOYEE_ACTIVITY_DAYS),
    queryFn: async () =>
      array(await teamApi.get<ActivityRow[]>(`${base(spaceId)}/usage/employee-activity${qs({ days: EMPLOYEE_ACTIVITY_DAYS, tz: viewerTz() })}`)),
    enabled: !!spaceId,
  });
export const employeeRunCountsOptions = (spaceId: string) =>
  queryOptions({
    queryKey: employeeKeys.runCounts(spaceId),
    queryFn: async () => array(await teamApi.get<{ employee_id: string; run_count: number }[]>(`${base(spaceId)}/usage/employee-run-counts`)),
    enabled: !!spaceId,
  });

// ---------------------------------------------------------------------------
// 项目详情
// ---------------------------------------------------------------------------

export type ProjectIssue = Pick<TeamIssue, 'id' | 'identifier' | 'title'>;
export interface HostCandidate {
  id: string;
  label: string;
}

/** 挂在 `projectKeys.all` 之下：`project:` / `issue:` 事件的前缀失效连带刷新 */
export const projectDetailKeys = {
  detail: (spaceId: string, id: string) => ['projects', spaceId, 'detail', id] as const,
  resources: (spaceId: string, id: string) => ['projects', spaceId, 'resources', id] as const,
  issues: (spaceId: string, id: string) => ['projects', spaceId, 'issues', id] as const,
  /** 项目的三份数据一起 */
  allOf: (spaceId: string, id: string) =>
    [projectDetailKeys.detail(spaceId, id), projectDetailKeys.resources(spaceId, id), projectDetailKeys.issues(spaceId, id)] as const,
  sshHosts: (spaceId: string) => ['workspaces', spaceId, 'ssh-host-candidates'] as const,
};
export const projectDetailOptions = (spaceId: string, id: string) =>
  queryOptions({
    queryKey: projectDetailKeys.detail(spaceId, id),
    queryFn: ({ signal }) => teamApi.get<TeamProject>(`/team/v1/projects/${encodeURIComponent(id)}`, signal),
    enabled: !!spaceId && !!id,
    retry: retryUnlessGone,
  });
export const projectResourcesOptions = (spaceId: string, id: string) =>
  queryOptions({
    queryKey: projectDetailKeys.resources(spaceId, id),
    queryFn: async ({ signal }) => array(await teamApi.get<TeamProjectResource[]>(`/team/v1/projects/${encodeURIComponent(id)}/resources`, signal)),
    enabled: !!spaceId && !!id,
  });
/** 只给「N 条任务运行失败」用（编号、标题）；任务区自己取数 */
export const projectIssuesOptions = (spaceId: string, id: string) =>
  queryOptions({
    queryKey: projectDetailKeys.issues(spaceId, id),
    queryFn: async () =>
      array((await teamApi.get<{ issues: ProjectIssue[] }>(`${base(spaceId)}/issues?project=${encodeURIComponent(id)}`))?.issues),
    enabled: !!spaceId && !!id,
  });

/** SSH 资源可选的主机：各员工工位上配的 SSH 主机。没有事件，每次打开对话框先显示缓存同时重取 */
export const sshHostCandidatesOptions = (spaceId: string, enabled: boolean) =>
  queryOptions({
    queryKey: projectDetailKeys.sshHosts(spaceId),
    queryFn: async (): Promise<HostCandidate[]> => {
      const employees = await teamApi.get<Array<{ id: string; name: string }>>(`${base(spaceId)}/employees`).catch(() => []);
      const lists = await Promise.all(
        employees.map((e) =>
          teamApi
            .get<Array<{ id: string; host: string; user?: string; port?: number }>>(`/team/v1/employees/${e.id}/ssh-hosts`)
            .then((hosts) => array(hosts).map((h) => ({ id: h.id, label: `${e.name} · ${h.user ? `${h.user}@` : ''}${h.host}` })))
            .catch(() => [] as HostCandidate[]),
        ),
      );
      const seen = new Set<string>();
      return lists.flat().filter((h) => (seen.has(h.id) ? false : (seen.add(h.id), true)));
    },
    enabled: enabled && !!spaceId,
    staleTime: 0,
  });

// ---------------------------------------------------------------------------
// 唤醒
// ---------------------------------------------------------------------------

export interface WakeupInventoryParams {
  scope: WakeupScope;
  offset: number;
  limit: number;
  kind: string;
  source: string;
  employeeId: string;
  search: string;
}
export interface WakeupCues {
  summaries: Record<string, WakeupSummary>;
  paused: Set<string>;
}
export const wakeupKeys = {
  all: (spaceId: string) => ['workspaces', spaceId, 'wakeups'] as const,
  inventory: (spaceId: string, params: WakeupInventoryParams) => ['workspaces', spaceId, 'wakeups', 'inventory', params] as const,
  cues: (spaceId: string) => ['workspaces', spaceId, 'wakeups', 'cues'] as const,
  issue: (spaceId: string, issueId: string) => ['workspaces', spaceId, 'wakeups', 'issue', issueId] as const,
  childDone: (spaceId: string, issueId: string) => ['workspaces', spaceId, 'wakeups', 'child-done', issueId] as const,
  spaceChildDone: (spaceId: string) => ['workspaces', spaceId, 'wakeups', 'space-child-done'] as const,
  runs: (spaceId: string, issueId: string, wakeupId: string, lastRunId: string | null) =>
    ['workspaces', spaceId, 'wakeups', 'runs', issueId, wakeupId, lastRunId] as const,
};

export const wakeupInventoryOptions = (spaceId: string, params: WakeupInventoryParams) =>
  queryOptions({
    queryKey: wakeupKeys.inventory(spaceId, params),
    queryFn: () =>
      teamApi.get<Inventory>(
        `${base(spaceId)}/wakeups${qs({
          scope: params.scope,
          offset: params.offset,
          limit: params.limit,
          kind: params.kind === 'all' ? '' : params.kind,
          source: params.source,
          employee_id: params.employeeId,
          search: params.search,
        })}`,
      ),
    enabled: !!spaceId,
    // 翻页 / 换筛选时先留着上一份
    placeholderData: (prev) => prev,
  });
export const wakeupCuesOptions = (spaceId: string) =>
  queryOptions({
    queryKey: wakeupKeys.cues(spaceId),
    queryFn: async (): Promise<WakeupCues> => {
      const [summaries, paused] = await Promise.all([
        teamApi.get<Record<string, WakeupSummary>>(`${base(spaceId)}/wakeup-summaries`).catch(() => null),
        teamApi.get<{ issue_id: string }[]>(`${base(spaceId)}/wakeups/paused`).catch((): { issue_id: string }[] => []),
      ]);
      return { summaries: summaries ?? {}, paused: new Set(array(paused).map((p) => p.issue_id)) };
    },
    enabled: !!spaceId,
  });
export const issueWakeupsOptions = (spaceId: string, issueId: string, enabled = true) =>
  queryOptions({
    queryKey: wakeupKeys.issue(spaceId, issueId),
    queryFn: async () => array(await teamApi.get<Wakeup[]>(wakeupsPath(issueId))),
    enabled: enabled && !!issueId,
  });
export const childDoneOptions = (spaceId: string, issueId: string) =>
  queryOptions({
    queryKey: wakeupKeys.childDone(spaceId, issueId),
    // 没有系统规则（接口报错）就当没有
    queryFn: () => teamApi.get<SystemChildDone>(childDonePath(issueId)).catch(() => null),
    enabled: !!issueId,
  });
/** 设置·唤醒页的内置指令和单独改过的任务数；每次进页面重取 */
export const spaceChildDoneOptions = (spaceId: string) =>
  queryOptions({
    queryKey: wakeupKeys.spaceChildDone(spaceId),
    queryFn: () => teamApi.get<SpaceChildDone>(spaceChildDonePath(spaceId)),
    enabled: !!spaceId,
    staleTime: 0,
  });
/** 某条规则的触发记录；上次运行变了（key 里带 lastRunId）就是新的一份 */
export const wakeupRunsOptions = (spaceId: string, issueId: string, wakeupId: string, lastRunId: string | null) =>
  queryOptions({
    queryKey: wakeupKeys.runs(spaceId, issueId, wakeupId, lastRunId),
    queryFn: async () => array(await teamApi.get<WakeupRunRow[]>(`${wakeupPath(issueId, wakeupId)}/runs`)),
    enabled: !!issueId && !!wakeupId,
  });

// ---------------------------------------------------------------------------
// 保存的视图
// ---------------------------------------------------------------------------

/** 保存的视图所属的页面：任务页的视图 config.scope = 'issues'（`SavedViews.tsx` 的 `ISSUES_SCOPE` 即此值） */
export const ISSUES_VIEW_SCOPE = 'issues';
export const savedViewKeys = {
  all: (spaceId: string) => ['workspaces', spaceId, 'issue-views'] as const,
};
export const savedViewsOptions = (spaceId: string, scope: 'issues' | 'my' | 'all' = ISSUES_VIEW_SCOPE) =>
  queryOptions({
    queryKey: savedViewKeys.all(spaceId),
    queryFn: async () =>
      array(await teamApi.get<SavedView[]>(`${base(spaceId)}/issue-views`)),
    select: (views) => views.filter((view) => {
      const viewScope = view.config?.scope ?? ISSUES_VIEW_SCOPE;
      return scope === 'all' ? viewScope === ISSUES_VIEW_SCOPE || viewScope === 'my' : viewScope === scope;
    }),
    enabled: !!spaceId,
  });
