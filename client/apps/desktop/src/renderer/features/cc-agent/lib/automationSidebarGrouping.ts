// Modified by the Kwork project.
import { isDialogueSession } from '@/lib/sessionKind';
import type { Session } from '@/lib/ccAgent.types';
import type { Schedule } from '@cindy/maker-scheduler';
import type { FailedScheduleRunSnapshot } from '../../scheduler/lib/failedScheduleDismissal';

import {
  getAutomationSessionDisplayTitle,
  isAutomationGeneratedSession,
} from './scheduledSessionGrouping';
import { normalizeWorkingDir } from './projectGrouping';
import { sessionActivityMs } from './dateSessionGrouping';
import {
  getSessionListCollapseView,
  SESSION_LIST_COLLAPSE_MIN_VISIBLE_COUNT,
} from './sessionListCollapse';

export interface AutomationScheduleSessionInfo {
  scheduleId: string;
  scheduleName: string;
  scheduleStatus?: Schedule['status'];
  scheduleSource?: Schedule['source'];
  nextFireAt?: number;
  workingDir?: string;
  projectConfigId?: string;
  unreadRunIds: string[];
  hasUnreadRun: boolean;
  /**
   * unreadRunIds 里未成功结局(`failed` / `interrupted`)的子集。
   * `aborted` 生而已读,不算未读失败。
   */
  unreadFailedRunIds: string[];
  /** 存在失败/中断历史；不随已读变化，用于保留失败提示。 */
  hasFailedRun?: boolean;
  /** 最近一次失败/中断的身份，不随已读变化；关闭提示只针对这次历史快照。 */
  latestFailedRun?: FailedScheduleRunSnapshot;
  /** 该 session 上最近一次未读失败/中断 run，供单次重试或继续操作使用。 */
  latestUnreadFailedRunId?: string;
  /**
   * 是否至少有一个未读失败 run —— 侧栏右侧据此涂红,而不是和成功完成一样涂绿。
   */
  hasUnreadFailedRun: boolean;
}

export function unreadSuccessScheduleRunIds(
  info: Pick<AutomationScheduleSessionInfo, 'unreadRunIds' | 'unreadFailedRunIds'>,
): string[] {
  if (info.unreadFailedRunIds.length === 0) return info.unreadRunIds;
  const failed = new Set(info.unreadFailedRunIds);
  return info.unreadRunIds.filter((id) => !failed.has(id));
}

export interface AutomationSessionGroup {
  id: string;
  /** 追加设备作用域前的分组 id；仅用于继承旧版持久化偏好。 */
  legacyId?: string;
  scheduleId?: string;
  scheduleStatus?: Schedule['status'];
  scheduleSource?: Schedule['source'];
  nextFireAt?: number;
  workingDir?: string;
  projectConfigId?: string;
  /** 分组所属的 device-link 被控设备；本机分组为 null / 缺省。 */
  deviceLinkDeviceId?: string | null;
  title: string;
  sessions: Session[];
  attentionSessionIds: string[];
}

export type SidebarSessionEntry =
  | { kind: 'session'; session: Session }
  | { kind: 'automation-group'; group: AutomationSessionGroup };

export type AutomationScheduleAction =
  'run' | 'edit' | 'toggle-pause' | 'delete' | 'mark-read' | 'archive-all';

interface ScopedAutomationGroupKey {
  key: string;
  legacyKey?: string;
}

function fallbackAutomationGroupKey(session: Session): ScopedAutomationGroupKey {
  const workspace = isDialogueSession(session) ? 'dialogue' : 'project';
  const dir = normalizeWorkingDir(session.workingDir) ?? '__no_working_dir__';
  const title = getAutomationSessionDisplayTitle(session).trim() || session.id;
  return scopeAutomationGroupKey(`fallback:${workspace}:${dir}:${title}`, session);
}

function scopeAutomationGroupKey(key: string, session: Session): ScopedAutomationGroupKey {
  const deviceId = session.deviceLinkDeviceId?.trim();
  return deviceId ? { key: `${key}:device:${deviceId}`, legacyKey: key } : { key };
}

export function getAutomationSidebarGroupInfo(
  session: Session,
  scheduleSessionIndex?: ReadonlyMap<string, AutomationScheduleSessionInfo>,
): {
  key: string;
  legacyKey?: string;
  title: string;
  scheduleId?: string;
  scheduleStatus?: Schedule['status'];
  scheduleSource?: Schedule['source'];
  nextFireAt?: number;
  workingDir?: string;
  projectConfigId?: string;
  deviceLinkDeviceId?: string | null;
} | null {
  if (!isAutomationGeneratedSession(session)) return null;

  const indexed = scheduleSessionIndex?.get(session.id);
  if (indexed) {
    const scopedKey = scopeAutomationGroupKey(`schedule:${indexed.scheduleId}`, session);
    return {
      ...scopedKey,
      scheduleId: indexed.scheduleId,
      scheduleStatus: indexed.scheduleStatus,
      scheduleSource: indexed.scheduleSource,
      nextFireAt: indexed.nextFireAt,
      workingDir: indexed.workingDir,
      projectConfigId: indexed.projectConfigId,
      deviceLinkDeviceId: session.deviceLinkDeviceId ?? null,
      title: indexed.scheduleName,
    };
  }

  const fallbackKey = fallbackAutomationGroupKey(session);
  return {
    ...fallbackKey,
    deviceLinkDeviceId: session.deviceLinkDeviceId ?? null,
    title: getAutomationSessionDisplayTitle(session),
  };
}

export function groupAutomationSidebarEntries(
  sessions: readonly Session[],
  options: {
    notifications: ReadonlySet<string>;
    scheduleSessionIndex?: ReadonlyMap<string, AutomationScheduleSessionInfo>;
  },
): SidebarSessionEntry[] {
  const groups = new Map<string, AutomationSessionGroup>();
  const sessionGroupKey = new Map<string, string>();

  for (const session of sessions) {
    const groupInfo = getAutomationSidebarGroupInfo(session, options.scheduleSessionIndex);
    if (!groupInfo) continue;

    const existing = groups.get(groupInfo.key);
    if (existing) {
      existing.sessions.push(session);
      if (options.notifications.has(session.id)) existing.attentionSessionIds.push(session.id);
      if (existing.nextFireAt == null && groupInfo.nextFireAt != null) {
        existing.nextFireAt = groupInfo.nextFireAt;
      }
    } else {
      groups.set(groupInfo.key, {
        id: groupInfo.key,
        legacyId: groupInfo.legacyKey,
        scheduleId: groupInfo.scheduleId,
        scheduleStatus: groupInfo.scheduleStatus,
        scheduleSource: groupInfo.scheduleSource,
        nextFireAt: groupInfo.nextFireAt,
        workingDir: groupInfo.workingDir,
        projectConfigId: groupInfo.projectConfigId,
        deviceLinkDeviceId: groupInfo.deviceLinkDeviceId ?? null,
        title: groupInfo.title,
        sessions: [session],
        attentionSessionIds: options.notifications.has(session.id) ? [session.id] : [],
      });
    }
    sessionGroupKey.set(session.id, groupInfo.key);
  }

  const emittedGroups = new Set<string>();
  const entries: SidebarSessionEntry[] = [];

  for (const session of sessions) {
    const groupKey = sessionGroupKey.get(session.id);
    const group = groupKey ? groups.get(groupKey) : undefined;
    if (!group || group.sessions.length <= 1) {
      entries.push({ kind: 'session', session });
      continue;
    }
    if (emittedGroups.has(group.id)) continue;
    emittedGroups.add(group.id);
    entries.push({ kind: 'automation-group', group });
  }

  return entries;
}

export interface AutomationGroupChildView {
  /** 组头底下实际要渲染的子运行(收起 / 展开 / 冻结三态统一出口)。 */
  visibleSessions: Session[];
  /** 收起态是否还有被折叠的子运行 —— 决定是否显示「显示全部 N 个」。 */
  isOverflowing: boolean;
  /** 组内子运行总数(「显示全部 N 个」里的 N)。 */
  totalCount: number;
  /** 收起态被折叠隐藏的子运行数量。 */
  hiddenCount: number;
}

export interface AutomationGroupChildViewOptions {
  notifications: ReadonlySet<string>;
  runningSessionIds?: ReadonlySet<string>;
  showAll: boolean;
  headerSessionId?: string;
  activeSessionId?: string;
  frozenVisibleSessionIds?: readonly string[] | null;
  /** 展开时历史列表默认展示的条数。 */
  minVisibleCount?: number;
  collapsed?: boolean;
  /** 未读、错误和待回复的运行在收起时仍可见。 */
  alertSessionIds?: ReadonlySet<string>;
}

/** 展开时列历史并保留常规列表的折叠规则，收起时露出除组头所代表任务外的全部未读和待处理运行。 */
export function getAutomationGroupChildView(
  group: AutomationSessionGroup,
  options: AutomationGroupChildViewOptions,
): AutomationGroupChildView {
  const allRuns = group.sessions;
  const withoutOverflow = (visibleSessions: Session[]): AutomationGroupChildView => ({
    visibleSessions,
    isOverflowing: false,
    totalCount: allRuns.length,
    hiddenCount: 0,
  });

  if (options.collapsed) {
    const visibleSessions = allRuns.filter(
      (session) => session.id !== options.headerSessionId && options.alertSessionIds?.has(session.id),
    );
    return {
      visibleSessions,
      isOverflowing: false,
      totalCount: visibleSessions.length,
      hiddenCount: 0,
    };
  }

  // 展开:全量子运行。
  if (options.showAll) return withoutOverflow(allRuns);

  // 冻结:用户在收起态点进某条子运行后,锁定点击瞬间的可见布局,避免列表跳动。
  if (options.frozenVisibleSessionIds) {
    const byId = new Map(allRuns.map((session) => [session.id, session]));
    const frozenSessions = options.frozenVisibleSessionIds
      .map((sessionId) => byId.get(sessionId))
      .filter((session): session is Session => Boolean(session));
    return withoutOverflow(frozenSessions);
  }

  // 默认展开态:全部运行套用普通对话同款折叠,每条(含被组头代表的最新一条)各自成行。
  const view = getSessionListCollapseView({
    entries: allRuns,
    minVisibleCount: options.minVisibleCount ?? SESSION_LIST_COLLAPSE_MIN_VISIBLE_COUNT,
    showAll: false,
    disableCollapse: false,
    isFiltering: false,
    isActiveEntry: (session) => session.id === options.activeSessionId,
    hasAttentionEntry: (session) =>
      options.notifications.has(session.id) ||
      (options.runningSessionIds?.has(session.id) ?? false),
  });
  return {
    visibleSessions: [...view.visibleEntries],
    isOverflowing: view.isOverflowing,
    totalCount: allRuns.length,
    hiddenCount: view.hiddenCount,
  };
}

/** 仅取组头底下要渲染的子运行列表(组件需要溢出信息时用 getAutomationGroupChildView)。 */
export function getVisibleAutomationGroupSessions(
  group: AutomationSessionGroup,
  options: AutomationGroupChildViewOptions,
): Session[] {
  return getAutomationGroupChildView(group, options).visibleSessions;
}

/**
 * 组内「最新一条」运行:按 sessionActivityMs(updatedAt / userSendAt 取较新)降序取首。
 * 侧栏组头(折叠态)用它作为整组的代表 —— 状态、running/loading、点击打开目标都跟这条一致
 * (「组头 = 最新一条运行的代理」)。group.sessions 恒非空(分组至少 2 条),返回可能仍为
 * undefined 仅为类型安全兜底。
 */
export function getAutomationGroupLatestSession(
  group: AutomationSessionGroup,
): Session | undefined {
  let latest: Session | undefined;
  let latestMs = -Infinity;
  for (const session of group.sessions) {
    const ms = sessionActivityMs(session);
    if (ms > latestMs) {
      latestMs = ms;
      latest = session;
    }
  }
  return latest;
}

export function getAutomationGroupPrimarySession(
  group: AutomationSessionGroup,
  notifications: ReadonlySet<string>,
  options: {
    runningSessionIds?: ReadonlySet<string>;
    preferredSessionId?: string | null;
  } = {},
): Session | undefined {
  const { runningSessionIds, preferredSessionId } = options;
  if (runningSessionIds) {
    const running = group.sessions.find((session) => runningSessionIds.has(session.id));
    if (running) return running;
  }
  if (preferredSessionId) {
    const preferred = group.sessions.find((session) => session.id === preferredSessionId);
    if (preferred) return preferred;
  }
  const attentionSessions = group.sessions.filter((session) => notifications.has(session.id));
  return attentionSessions[0] ?? group.sessions[0];
}
