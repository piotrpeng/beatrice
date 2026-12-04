/**
 * 各功能页的实时事件 → 缓存失效规则（并进 `realtime.ts` 的 `ALL_RULES`）。
 * 页面里不再自己订阅事件：事件来了只失效 key，在看的 query 自己重取，没人看的等下次挂载。
 * 员工 / 运行类事件沿用外壳的 1s 合并（`state: true`），其余 100ms 防抖。
 */
import type { QueryKey } from '@tanstack/react-query';

import type { Rule } from './realtime';
import { projectKeys, workspaceKeys } from './queries';
import { autopilotKeys, channelKeys, employeeKeys, goalKeys, projectFileKeys, quickActionKeys, savedViewKeys, squadKeys, skillKeys, templateKeys, usageKeys, vcsKeys, wakeupKeys } from './pageQueries';
import type { SpaceDetail } from '../spaces/useSpace';
import { CHILD_DONE_ENABLED_SETTING, CHILD_DONE_INSTRUCTION_SETTING } from '../wakeups/model';

const payloadOf = (event: { payload?: unknown }) => (event.payload ?? {}) as Record<string, unknown>;

const inSpace = (spaceId: string | null, ...keys: Array<(s: string) => QueryKey>): QueryKey[] =>
  spaceId ? keys.map((k) => k(spaceId)) : [];

export const PAGE_RULES: Rule[] = [
  { prefix: 'skill:', keys: (s) => inSpace(s, skillKeys.all) },
  // 员工挂载 / 归档会改 Skill 的「使用者」数；只带列表、详情、员工名下的，不碰版本历史
  {
    prefix: 'employee:',
    state: true,
    keys: (s) => inSpace(s, skillKeys.list, skillKeys.detailAll, skillKeys.employeeAll),
  },
  { prefix: 'template:', keys: () => [templateKeys.all()] },
  { prefix: 'quick_action:', keys: (s) => inSpace(s, quickActionKeys.all) },
  { prefix: 'pull_request:', keys: (s) => inSpace(s, vcsKeys.connections) },
  // 机器人连上 / 断开；员工归档、改名由 employee: / display:changed 覆盖
  { prefix: 'channel:', keys: (s) => inSpace(s, channelKeys.all) },
  { prefix: 'autopilot:', keys: (s) => inSpace(s, autopilotKeys.all) },
  // 小队成员忙不忙：运行和员工状态变了就重取（run:message 在总入口已忽略）
  { prefix: 'run:', state: true, keys: (s) => inSpace(s, squadKeys.statusAll) },
  { prefix: 'employee:', state: true, keys: (s) => inSpace(s, squadKeys.statusAll) },
  // 小队详情的「最近工作」：任务新建、改状态、换负责人都要重取
  { prefix: 'issue:', keys: (s) => inSpace(s, squadKeys.workAll) },
  { prefix: 'goal:', keys: (s) => inSpace(s, goalKeys.all) },
  { prefix: 'goal_update:', keys: (s) => inSpace(s, goalKeys.all) },
  { prefix: 'goal_ledger:', keys: (s) => inSpace(s, goalKeys.detailAll) },
  { prefix: 'goal_iteration:', keys: (s) => inSpace(s, goalKeys.all) },
  { prefix: 'goal_check:', keys: (s) => inSpace(s, goalKeys.detailAll) },
  // 目标详情的用量和迷你柱：运行入队、开跑、结束都跟着变
  { prefix: 'run:', state: true, keys: (s) => inSpace(s, goalKeys.detailAll) },
  // 目标详情里挂着任务的进度，任务变了详情跟着变（列表不带任务，不动）
  { prefix: 'issue:', keys: (s) => inSpace(s, goalKeys.detailAll) },
  // 运行结束：空间用量页整体失效；员工的用量卡只刷这名员工的
  ...(['run:completed', 'run:failed', 'run:cancelled'] as const).map(
    (prefix): Rule => ({
      prefix,
      state: true,
      keys: (s, e) => {
        if (!s) return [];
        const employeeId = (payloadOf(e) as { employee_id?: string }).employee_id;
        return [usageKeys.pageAll(s), ...(employeeId ? [usageKeys.employeeAll(s, employeeId)] : [])];
      },
    }),
  ),
  // 员工详情上的 Skill 数、所有者名：Skill / 成员变了跟着变（员工、运行事件已由外壳按 employees 前缀刷新）
  { prefix: 'skill:', keys: (s) => inSpace(s, employeeKeys.detailAll) },
  { prefix: 'member:', keys: (s) => inSpace(s, employeeKeys.detailAll) },
  // 修改记录：只刷出事的那名员工的
  {
    prefix: 'employee_revision:created',
    keys: (s, e) => {
      const id = (payloadOf(e) as { revision?: { employee_id?: string } }).revision?.employee_id;
      return s && id ? [employeeKeys.revisions(s, id)] : [];
    },
  },
  // 列表上的「近 30 天运行数 / 走势」：运行入队（数要变）或结束（活动要变）时重取
  ...(['run:queued', 'run:completed', 'run:failed', 'run:cancelled'] as const).map(
    (prefix): Rule => ({ prefix, state: true, keys: (s) => inSpace(s, employeeKeys.statsAll) }),
  ),
  // 项目资源（仓库地址等）变了：项目详情及其资源 / 失败任务一并刷（项目、任务事件已由外壳按 projects 前缀刷新）
  { prefix: 'project_resource:', keys: (s) => inSpace(s, projectKeys.all) },
  {
    prefix: 'project_files:changed',
    keys: (_s, e) => {
      const id = payloadOf(e).resource_id;
      return typeof id === 'string' && id ? [projectFileKeys.all(id)] : [];
    },
  },
  { prefix: 'issue_view:', keys: (s) => inSpace(s, savedViewKeys.all) },
  // 唤醒：清单、卡片上的小标、任务上的规则 / 触发记录一起刷
  { prefix: 'wakeup:', keys: (s) => inSpace(s, wakeupKeys.all) },
  {
    prefix: 'space:updated',
    keys: (spaceId, event, queryClient) => {
      const settings = (payloadOf(event) as { space?: Pick<SpaceDetail, 'settings'> }).space?.settings;
      if (!spaceId || !settings) return [];
      const previous = queryClient.getQueryData<SpaceDetail>(workspaceKeys.detail(spaceId))?.settings;
      if (previous) {
        const sameEnabled = (previous[CHILD_DONE_ENABLED_SETTING] !== false) === (settings[CHILD_DONE_ENABLED_SETTING] !== false);
        const sameInstruction = (previous[CHILD_DONE_INSTRUCTION_SETTING] ?? '') === (settings[CHILD_DONE_INSTRUCTION_SETTING] ?? '');
        if (sameEnabled && sameInstruction) return [];
      }
      return [wakeupKeys.all(spaceId)];
    },
  },
  // 任务上的规则：这次运行属于该任务 / 任务自己或其父任务变了（子任务开关、挂摘、换负责人都会改系统规则在等什么）
  {
    prefix: 'run:',
    state: true,
    keys: (s, e) => {
      const id = (payloadOf(e) as { issue_id?: string }).issue_id;
      return s && id ? [wakeupKeys.issue(s, id), wakeupKeys.childDone(s, id)] : [];
    },
  },
  {
    prefix: 'issue:',
    keys: (s, e) => {
      const p = payloadOf(e) as { issue_id?: string; issue?: { id?: string; parent_id?: string | null }; prev?: { parent_id?: string | null } };
      const ids = new Set([p.issue_id, p.issue?.id, p.issue?.parent_id, p.prev?.parent_id].filter((x): x is string => !!x));
      return s ? [...ids].flatMap((id) => [wakeupKeys.issue(s, id), wakeupKeys.childDone(s, id)]) : [];
    },
  },
];
