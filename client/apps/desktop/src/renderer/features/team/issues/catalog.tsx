/**
 * 团队空间的「字典」：状态库、标签、自定义属性、成员、数字员工、小队、项目，外加我派活给谁的次数。
 * 团队外壳（主窗口 `TeamLayout`、独立任务窗口 `TeamIssueWindowLayout`）各挂一份 <SpaceCatalogProvider>，页面不再自己包；
 * 不在 Provider 里调 {@link useIssueCatalog} 直接抛错。
 * 成员 / 数字员工 / 小队的名字和头像一律按 id 从这里取（`actorName` / `actorAvatar`），不用接口里带的快照：
 * 数据来自共享缓存（`query/queries.ts`），改名、换头像的实时事件一到就失效重取，所有页面一起变。
 */
import { useQuery } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useMemo, type ReactNode } from 'react';

import { teamQueryClient } from '../query/client';
import {
  assigneeFrequencyOptions,
  employeeDictionaryOptions,
  employeeListOptions,
  issueStatusKeys,
  labelKeys,
  labelListOptions,
  memberListOptions,
  projectKeys,
  projectListOptions,
  propertyKeys,
  propertyListOptions,
  squadAllListOptions,
  squadListOptions,
  statusListOptions,
  type ProjectRow,
  workspaceKeys,
} from '../query/queries';
import { useTeamSpaceId } from '../nav';
import type { SquadMember } from '../squads/squadData';
import { useTeamMe } from '../useTeamMe';
import type {
  ActorType,
  TeamEmployeeLite,
  TeamLabel,
  TeamMember,
  TeamProperty,
  TeamSquadLite,
  TeamStatus,
} from './types';

export interface IssueCatalog {
  spaceId: string;
  statuses: TeamStatus[];
  labels: TeamLabel[];
  properties: TeamProperty[];
  members: TeamMember[];
  employees: TeamEmployeeLite[];
  squads: TeamSquadLite[];
  /** 任务的可分配项目。现有项目关系按 id 查整个字典。 */
  projects: ProjectRow[];
  archivedProjects?: ReadonlyMap<string, ProjectRow>;
  archivedProjectsPending?: boolean;
  /** 我把任务派给谁的次数（`<类型>:<id>` → 次数，照 Multica assignee-frequency），负责人选择器按它排序 */
  frequency: Map<string, number>;
  loaded: boolean;
  /** 我在这个团队空间里的成员行（按 `GET /team/v1/me` 的 id 对上） */
  me: TeamMember | undefined;
  refresh: () => void;
  status: (key: string) => TeamStatus | undefined;
  actorName: (type: string | null | undefined, id: string | null | undefined) => string;
  /** 字典里这个人 / 员工 / 小队的头像；不在字典里（已删除、已移出空间）为 undefined，存着空串表示没设头像 */
  actorAvatar: (type: string | null | undefined, id: string | null | undefined) => string | undefined;
  squadMemberPreview: (id: string) => SquadMember[] | undefined;
}

const CatalogContext = createContext<IssueCatalog | null>(null);

const NONE: never[] = [];
const FREQUENCY_NONE = new Map<string, number>();

/**
 * 字典由共享缓存里的几份 query 拼成（状态库、标签、属性、成员、员工、小队、项目、派活次数）：
 * 同一空间里多个页面 / 选择器同时用也只请求一次，切走再切回立刻有值。事件失效由外壳上的实时同步统一发。
 */
export function useLoadIssueCatalog(spaceId: string): IssueCatalog {
  const meId = useTeamMe()?.id;
  const statusesQ = useQuery(statusListOptions(spaceId), teamQueryClient);
  const labelsQ = useQuery(labelListOptions(spaceId), teamQueryClient);
  const propertiesQ = useQuery(propertyListOptions(spaceId), teamQueryClient);
  const membersQ = useQuery(memberListOptions(spaceId), teamQueryClient);
  const employeesQ = useQuery(employeeListOptions(spaceId), teamQueryClient);
  const employeeDictQ = useQuery(employeeDictionaryOptions(spaceId), teamQueryClient);
  const squadsQ = useQuery(squadListOptions(spaceId), teamQueryClient);
  const allSquadsQ = useQuery(squadAllListOptions(spaceId), teamQueryClient);
  const projectsQ = useQuery(projectListOptions(spaceId), teamQueryClient);
  const archivedProjectsQ = useQuery(projectListOptions(spaceId, true), teamQueryClient);
  const frequencyQ = useQuery(assigneeFrequencyOptions(spaceId), teamQueryClient);

  // 小队 / 项目 / 派活次数接口没上线（报错）时当空，不挡住整个字典
  const loaded = !!spaceId && [statusesQ, labelsQ, propertiesQ, membersQ, employeesQ, employeeDictQ, squadsQ, projectsQ, frequencyQ].every((q) => !q.isPending);

  const refresh = useCallback(() => {
    if (!spaceId) return;
    for (const queryKey of [
      issueStatusKeys.list(spaceId),
      labelKeys.list(spaceId),
      propertyKeys.list(spaceId),
      workspaceKeys.members(spaceId),
      workspaceKeys.employees(spaceId),
      workspaceKeys.squads(spaceId),
      projectKeys.list(spaceId),
      projectListOptions(spaceId, true).queryKey,
      workspaceKeys.assigneeFrequency(spaceId),
    ]) {
      void teamQueryClient.invalidateQueries({ queryKey });
    }
  }, [spaceId]);

  const statuses = statusesQ.data ?? NONE;
  const members = (membersQ.data ?? NONE) as TeamMember[];
  const allEmployees = employeesQ.data;
  const dictionaryEmployees = employeeDictQ.data;
  const allSquads = squadsQ.data;
  const namedSquads = allSquadsQ.data;
  const archivedProjects = useMemo(
    () => archivedProjectsQ.data && new Map(archivedProjectsQ.data.map((project) => [project.id, project])),
    [archivedProjectsQ.data],
  );
  const frequencyRows = frequencyQ.data;
  const employees = useMemo(() => (allEmployees ?? NONE).filter((e) => !e.archived_at) as TeamEmployeeLite[], [allEmployees]);
  const squads = useMemo(() => (allSquads ?? NONE).filter((s) => !s.archived_at), [allSquads]);
  const frequency = useMemo(
    () => (frequencyRows ? new Map(frequencyRows.map((f) => [`${f.assignee_type}:${f.assignee_id}`, f.frequency])) : FREQUENCY_NONE),
    [frequencyRows],
  );

  return useMemo(() => {
    const statusMap = new Map(statuses.map((s) => [s.key, s]));
    const names = new Map<string, string>();
    const avatars = new Map<string, string>();
    for (const m of members) {
      names.set(`member:${m.user_id}`, m.display_name || m.username);
      avatars.set(`member:${m.user_id}`, m.avatar ?? '');
    }
    // 名字、头像表用含已归档、已删除的全量（dictionaryEmployees）：归档 / 已删除员工负责的任务、历史评论、旧提及仍要显示；
    // 选择器只给未归档、未删除的（employees）
    for (const e of dictionaryEmployees ?? allEmployees ?? NONE) {
      names.set(`employee:${e.id}`, e.name);
      avatars.set(`employee:${e.id}`, e.avatar ?? '');
    }
    const squadRows = namedSquads ?? allSquads ?? NONE;
    const squadById = new Map(squadRows.map((s) => [s.id, s]));
    for (const s of squadRows) {
      names.set(`squad:${s.id}`, s.name);
      avatars.set(`squad:${s.id}`, s.avatar ?? '');
    }
    return {
      spaceId,
      statuses,
      labels: labelsQ.data ?? NONE,
      properties: propertiesQ.data ?? NONE,
      members: members.filter((member) => member.role !== 'guest'),
      employees,
      squads,
      projects: projectsQ.data ?? NONE,
      archivedProjects,
      archivedProjectsPending: archivedProjectsQ.isPending,
      frequency,
      loaded,
      me: members.find((m) => m.user_id === meId),
      refresh,
      status: (key: string) => statusMap.get(key),
      actorName: (type, id) => (type && id ? (names.get(`${type}:${id}`) ?? '') : ''),
      actorAvatar: (type, id) => (type && id ? avatars.get(`${type}:${id}`) : undefined),
      squadMemberPreview: (id) => squadById.get(id)?.member_preview,
    };
  }, [spaceId, statuses, labelsQ.data, propertiesQ.data, members, employees, squads, allEmployees, dictionaryEmployees, allSquads, namedSquads, projectsQ.data, archivedProjects, archivedProjectsQ.isPending, frequency, loaded, refresh, meId]);
}

export function IssueCatalogProvider({ spaceId, children }: { spaceId: string; children: ReactNode }) {
  const catalog = useLoadIssueCatalog(spaceId);
  return <CatalogContext.Provider value={catalog}>{children}</CatalogContext.Provider>;
}

/** 按路由里的 `:spaceId` 挂字典：两个团队外壳用它（测试渲染页面时也用它模拟外壳） */
export function SpaceCatalogProvider({ children }: { children: ReactNode }) {
  return <IssueCatalogProvider spaceId={useTeamSpaceId()}>{children}</IssueCatalogProvider>;
}

/** 取当前团队空间的字典。外壳都挂了 Provider，拿不到说明组件挂在了团队外壳外面，直接抛错，不静默给空字典。 */
export function useIssueCatalog(): IssueCatalog {
  const catalog = useContext(CatalogContext);
  if (!catalog) throw new Error('useIssueCatalog() must be used inside <IssueCatalogProvider>');
  return catalog;
}

export function isAgentAssignee(type: ActorType | string | null | undefined): boolean {
  return type === 'employee' || type === 'squad';
}
