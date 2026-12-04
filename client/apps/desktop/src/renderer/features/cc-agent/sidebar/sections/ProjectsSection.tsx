/**
 * ProjectsSection — Sidebar 中部的 Projects 段
 * ---------------------------------------------------------------------------
 * Projects 段视觉规格：
 *   - Section 容器：vertical layout, gap 2
 *   - Section Title：padding [0, 12, 0, 24], height 24, space_between
 *     · 左：文字 "Projects" Inter 14 / 600 #262626 (Light) / #f5f0e8 (Dark)
 *       （2026-04-20 修订对齐设计稿；与 PinnedSection 同色）
 *       旁边的单箭头只负责收起 / 展开整个 Projects 列表，项目标题本身仍显示。
 *     · 右：Toggle All Button + Sidebar filter button
 *       Toggle All 保留原行为：收起 / 展开每个 ProjectNode 下面的会话，项目行仍显示。
 *   - Projects Tree：padding [4, 12, 0, 12], gap 4
 *     · 包含 UnclassifiedSection（若有）+ ProjectNode 列表
 *
 * ProjectNode 的展开折叠由父层受控；段级收起是本组件内的纯 UI 状态。
 * projects + unclassified 都为空时整段不渲染。
 *
 * 拖拽：projectOrder === 'custom' 且按项目分组时由 SortableList 接管。只从
 *   项目标题行 (`data-project-header`) 起手；子任务区 `data-no-drag`，标题行内
 *   按钮走 filter。不要把 handle 自己写进 filter，否则整行没有可拖热区。
 *   任务排序 (sortBy) 仍作用于组内任务与项目之后的散排对话。落定后写回
 *   manualProjectOrder。
 */
// Modified by the Kwork project.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Cloud,
  FolderOpen,
  MessagesSquare,
  Plus,
  SquarePen,
  Timer,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { MENU_ITEM_CLASS } from '../menuStyles';
import { DialogueGroupMenu } from '../DialogueGroupMenu';
import { SortableList } from '@/components/sidebar/SortableList';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { useSidebarMainViewMode } from '@/hooks/useSidebarCardMode';
import { ProjectNode } from './ProjectNode';
import { UnclassifiedSection } from './UnclassifiedSection';
import { getSessionListCollapseView } from '../../lib/sessionListCollapse';
import {
  getProjectCollapseLimit,
  getProjectSessionCollapseLimit,
} from '../../lib/sidebarCollapseConfig';
import {
  normalizeManualProjectOrder,
  mergeVisibleReorder,
  snapshotManualProjectOrder,
  loadDialogueGroupCollapsed,
  persistDialogueGroupCollapsed,
} from '../../hooks/helpers/sidebarFilterCore';
import {
  AUTOMATIONS_GROUP_KEY,
  buildMainListEntries,
  getMainListEntrySessions,
  holdViewedPriorityRank,
  partitionAutomationSessions,
  type MainListEntry,
  type MainListPriorityContext,
  type ViewedPriorityHoldState,
} from '../../lib/mainListModel';
import { getAutomationSidebarGroupInfo, groupAutomationSidebarEntries } from '../../lib/automationSidebarGrouping';
import { sidebarPriorityContext } from '../../lib/sidebarPriorityContext';
import { useViewedPriorityHold } from '../../hooks/useViewedPriorityHold';
import { buildSessionSourceLabelMap } from '../../lib/sessionSourceLabel';
import {
  awbHideDialogueEntry,
  awbRequireRemoteWorkspace,
} from '../../../../../shared/awbProductMode';
import { useSessionAttentionKindsWithOrcaLeads } from '../../lib/orcaLeadWorkerAttention';
import {
  getRemoteSessionActivity,
  useRemoteSessionActivityRevision,
} from '@/features/device-link/remoteSessionActivityStore';
import { useSessionAttentionUrgencySet } from '../../contexts/SessionAttentionUrgencyContext';
import { SidebarFilterPopover } from '../SidebarFilterPopover';
import { SidebarRightStatusIndicator } from '../SidebarRightStatusIndicator';
import { SectionCollapse } from '../SectionCollapse';
import { SessionEntryList, SessionEntryRows } from '../SessionEntryList';
import { useCollapsibleShowAll } from '../hooks/useCollapsibleShowAll';
import { useAutomationGroupsCollapsed } from '../../hooks/useAutomationGroupCollapsed';
import type { SessionClickHandler } from '../SessionItem';
import type { ProjectNode as ProjectNodeData } from '../../lib/projectGrouping';
import type { UseSidebarFilterReturn } from '../../hooks/useSidebarFilter';
import { DialogueStatusMenu } from './DialogueStatusMenu';
import type {
  AutomationScheduleAction,
  AutomationScheduleSessionInfo,
  AutomationSessionGroup,
} from '../../lib/automationSidebarGrouping';
import type { Session } from '@/lib/ccAgent.types';
import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import type { SessionMoveTarget } from '../sessionMoveTarget';
import { resolveCollapsedProjectAttentionTone } from '../projectCollapsedAttention';

const HEADER_HOVER_ACTION_CLASS = cn(
  'pointer-events-none opacity-0 transition-opacity duration-150',
  'group-hover/sidebar-header:pointer-events-auto group-hover/sidebar-header:opacity-100',
  // Pointer click focus must not pin these hover-only actions after the mouse leaves.
  // Keyboard focus-visible still reveals them for tab navigation.
  'has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100',
  // 段头内任一菜单(远程机器 / 整理侧边栏)展开时(其 trigger 带 data-state=open),
  // 整排 action 保持可见——鼠标移进展开的菜单、段头不再 hover 时,其它按钮不该消失。
  'group-has-[[data-state=open]]/sidebar-header:pointer-events-auto group-has-[[data-state=open]]/sidebar-header:opacity-100',
);

/** 手动排序只从项目标题行起手。点击折叠仍走标题行；SortableJS 的
 *  fallbackTolerance + ignoreNextClick 把点击和拖拽分开。 */
const MANUAL_PROJECT_SORT_HANDLE = '[data-project-header]';

/** 标题行里的按钮、以及子任务区,都不能当成"拖整个项目"的起点。 */
const MANUAL_PROJECT_SORT_FILTER = 'button, input, textarea, select, a, [data-no-drag]';

// 优先级排序的「看的时候钉住;只有从完成未读切走才置顶」是模块生命周期内的展示态,
// 不落盘。放模块级而不是组件 ref:ProjectsSection 重挂(含 React Strict Mode
// 双挂)不能丢掉正在看的档位,否则看的过程中会跳到其余档。
export const viewedPriorityHold: ViewedPriorityHoldState = {
  prevViewedId: undefined,
  heldPriorityRanks: new Map(),
  recentlyViewedAtMs: new Map(),
};

export function holdSidebarViewedPriority(
  sessionId: string,
  ctx: Parameters<typeof holdViewedPriorityRank>[2],
): void {
  holdViewedPriorityRank(viewedPriorityHold, sessionId, ctx);
}

export interface ProjectsSectionProps {
  unclassified: Session[];
  /** 已经按 filter.projects 过滤后、仅会被渲染的 Project 子集。 */
  projects: ProjectNodeData[];
  /**
   * 无项目归属(对话)的可见会话(D 期混排)。
   * 与项目行按同一口径混排;「对话归为一组」开启时收进对话组行。
   */
  dialogues: Session[];
  /** Full dialogue membership, including pinned rows, for group menu actions. */
  dialogueActionSessions?: readonly Session[];
  /**
   * 未经过用户筛选、但已排除“从侧栏移除”项目的候选集。
   * 用于 SidebarFilterPopover 与来源标签；隐藏项目不能从这些入口泄漏。
   */
  allKnownProjects: ProjectNodeData[];
  /**
   * 原始项目全集的规范 key。手动排序以此为 baseline，保证隐藏项目的
   * 位置记忆不会因用户拖动其它可见项目而被 GC。
   */
  allProjectKeysForOrder: readonly string[];
  /** 永久删除 AWB 项目（服务器文件 + 会话记录）。 */
  onDeleteProject: (project: ProjectNodeData) => void;
  /** F-PJ-10：filter 完整对象传给 Popover；段内不直接读取，仅透传给子组件。 */
  filter: UseSidebarFilterReturn;
  collapsed: Set<string>;
  isAllCollapsed: boolean;
  activeSessionId?: string;
  /**
   * 当前注视中的任务(files 路由下 activeSessionId 为空,回落到被浏览文件所属任务)。
   * 优先级排序用它钉住打开时的档位;只有从完成未读切走才置顶。
   */
  viewedSessionId?: string;
  /**
   * 折叠侧栏已经用同一次时钟投影好的优先级上下文。传入后展开列表直接使用，
   * 不再自己调用 Date.now() 做第二次 held / recently viewed 投影。
   */
  priorityContext?: MainListPriorityContext;
  /** 与 priorityContext 同一次投影的 hold，由展开列表在 layout 提交回模块状态。 */
  priorityHold?: ViewedPriorityHoldState;
  runningSessionIds: ReadonlySet<string>;
  /** /ctr 接管中的 sessionIds — SessionItem 用来切换左侧 icon */
  attachedSessionIds: ReadonlySet<string>;
  notifications: ReadonlySet<string>;
  scheduleSessionIndex: ReadonlyMap<string, AutomationScheduleSessionInfo>;
  selectedSessionIds?: ReadonlySet<string>;
  onSessionClick: SessionClickHandler;
  onAction: (id: string, action: 'delete' | 'archive' | 'archive-now' | 'unarchive') => void;
  onRename: (id: string, title: string) => void;
  onTogglePin: (id: string, currentlyPinned: boolean) => void;
  onMoveSession?: (id: string, target: SessionMoveTarget) => void;
  projectOptions?: readonly FolderPickerOption[];
  onScheduleAction: (group: AutomationSessionGroup, action: AutomationScheduleAction) => void;
  onToggleProject: (projectKey: string) => void;
  onToggleProjectPin: (project: ProjectNodeData, currentlyPinned: boolean) => void;
  onRenameProject: (project: ProjectNodeData, alias: string) => Promise<void>;
  onRemoveFromSidebar: (project: ProjectNodeData) => void;
  onCollapseAll: () => void;
  onExpandAll: () => void;
  /** 段头 ＋ →「打开文件夹」：选本机目录 → 上传成 Server 工作区并开会话。 */
  onCreateProject?: () => void;
  /** 段头 ＋ →「新建空白项目」：在 Server 创建工作区。 */
  onCreateEmptyProject?: () => void;
  /** 段头 ＋ →「远程连接」：打开 Server SSH 目录浏览。 */
  onAddRemoteProject?: () => void;
  /** delayed-create:在该 project 的 workingDir 下进 transient draft route。
   *  父层 wrapper 会处理"预填 workingDir 到 newMakerDraft store + navigate('/cc-agent/new')"。
   *  vendor 由用户在 NewMakerDraftRoute 内的 VendorSegmentedSwitcher 决定(读 draft.vendor)。 */
  onCreateInProject: (project: ProjectNodeData) => void;
  /** 用当前 project 锁定全局对话搜索入口。 */
  onOpenConversationSearch: (project: ProjectNodeData) => void;
  /** 在系统文件管理器中打开 project 的 workingDir。 */
  onOpenInExplorer: (workingDir: string) => void;
  onLinkCodexProject: (project: ProjectNodeData) => void;
  linkingCodexProject: string | null;
  /** 进入 workdir 文件浏览模式 (vscode-style file tree + body viewer)。 */
  onBrowseFiles: (project: ProjectNodeData) => void;
  /** 右键菜单 → 归档该 project 下所有非执行中的 session（带二次确认）。 */
  onArchiveAll: (project: ProjectNodeData) => void;
  /** 专属对话菜单使用完整组成员，不受组内折叠条数影响。 */
  onSearchDialogues: (sessions: readonly Session[]) => void;
  onArchiveAllDialogues: (sessions: readonly Session[]) => void;
  /** 「对话」组行右侧的新建入口(与项目行 SquarePen 等位):新建不绑项目的对话任务。 */
  onCreateDialogue: () => void;
  /** 对话设备解析在途时禁用新建(与旧对话段 createDisabled 同语义)。 */
  isCreateDialogueDisabled?: boolean;
}

export function ProjectsSection({
  unclassified,
  projects,
  dialogues,
  dialogueActionSessions = dialogues,
  allKnownProjects,
  allProjectKeysForOrder,
  filter,
  collapsed,
  isAllCollapsed,
  activeSessionId,
  viewedSessionId,
  priorityContext: suppliedPriorityContext,
  priorityHold,
  runningSessionIds,
  attachedSessionIds,
  notifications,
  scheduleSessionIndex,
  selectedSessionIds,
  onSessionClick,
  onAction,
  onRename,
  onTogglePin,
  onMoveSession,
  projectOptions,
  onScheduleAction,
  onToggleProject,
  onToggleProjectPin,
  onRenameProject,
  onRemoveFromSidebar,
  onDeleteProject,
  onCollapseAll,
  onExpandAll,
  onCreateProject,
  onCreateEmptyProject,
  onAddRemoteProject,
  onCreateInProject,
  onOpenConversationSearch,
  onOpenInExplorer,
  onLinkCodexProject,
  linkingCodexProject,
  onBrowseFiles,
  onArchiveAll,
  onSearchDialogues,
  onArchiveAllDialogues,
  onCreateDialogue,
  isCreateDialogueDisabled = false,
}: ProjectsSectionProps) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  // 主列表显示形态(B 期):text 紧凑行 / list 满宽两行卡。独立于置顶段的三态设置。
  const { mode: mainViewMode } = useSidebarMainViewMode();
  const mainSessionVariant: 'text' | 'list' = mainViewMode === 'list' ? 'list' : 'text';
  // SortableList 只在自定义项目顺序且按项目分组时挂载。
  // 折叠溢出且未点「显示全部」时禁用，避免只重排可见前缀。
  const customProjectOrder = filter.groupBy === 'project' && filter.projectOrder === 'custom';
  const projectDragEnabled = customProjectOrder;
  const projectKeysForOrderBaseline = allProjectKeysForOrder;
  const [isSectionCollapsed, setIsSectionCollapsed] = useState(false);
  const [showAllProjects, setShowAllProjects] = useCollapsibleShowAll(isSectionCollapsed);

  const getProjectId = useCallback((p: ProjectNodeData) => p.projectKey, []);

  const handleReorder = useCallback(
    (visibleNewOrder: string[]) => {
      // SortableList 给我们的是当前 **可见** projects 的新顺序。vendor / 项目过滤态下,
      // 不可见的 project 必须**保持原位** —— 与置顶拖拽同一套「原位 merge」语义
      // (mergeVisibleReorder),而不是把它们甩到末尾。做法:先取全量规范顺序作
      // baseline,再把可见新序原位填回。
      const fullOrder = normalizeManualProjectOrder(
        filter.manualProjectOrder,
        projectKeysForOrderBaseline,
      );
      const merged = mergeVisibleReorder(fullOrder, visibleNewOrder);
      filter.setManualProjectOrder(merged, projectKeysForOrderBaseline);
      if (filter.projectOrder !== 'custom') filter.setProjectOrder('custom');
    },
    [filter, projectKeysForOrderBaseline],
  );

  const SectionToggleIcon = isSectionCollapsed ? ChevronRight : ChevronDown;
  const sectionToggleLabel = isSectionCollapsed
    ? t('ccAgent.sidebar.projectsSectionToggleExpand')
    : t('ccAgent.sidebar.projectsSectionToggleCollapse');
  // toggleDisabled 用 allKnownProjects（不是过滤后的 projects），避免 filter 收窄到 0 时
  // 即便没真正可折叠的目标，也保留视觉一致——但禁用按钮以避免无意义点击。
  const projectNodesToggleDisabled = allKnownProjects.length === 0;
  // 折叠上限始终生效(用户定稿):任何筛选(最近活跃 / 状态 / 项目 / Vendor)、任何排序
  // (含「时间」)下,每项目都最多显示 N 条 + 「显示全部」。折叠是纯显示上限,与筛选正交;
  // 文字搜索是独立面板、不在本段内联过滤,故无需为它禁用。
  const disableSessionCollapse = false;

  // 优先级排序的 waiting 子集(等你处理:awaiting / error / 定时任务失败未读)。
  // 整表订阅仅限本聚合组件(store 头注的性能边界):本组件本就随 notifications
  // 整集变化重渲染,kinds 表与它同源同节拍,不额外放大。urgentSet 语义对齐
  // SessionItem 行内状态(isUrgentFromContext 视同 error)。
  const attentionKinds = useSessionAttentionKindsWithOrcaLeads();
  const urgentSet = useSessionAttentionUrgencySet();
  const remoteActivityRevision = useRemoteSessionActivityRevision();
  // 正在看的任务 id:files 路由下回落到被浏览文件所属任务。
  const viewedIdForSort = viewedSessionId ?? activeSessionId;
  const collapsedAttentionToneFor = useCallback(
    (sessions: readonly Session[]) =>
      resolveCollapsedProjectAttentionTone({
        sessions,
        runningSessionIds,
        notifications,
        attentionKinds,
        urgentSessionIds: urgentSet,
        remotePhaseOf: (sessionId) => getRemoteSessionActivity(sessionId)?.phase,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- remoteActivityRevision 代表 getRemoteSessionActivity 读到的整表内容
    [runningSessionIds, notifications, attentionKinds, urgentSet, remoteActivityRevision],
  );
  // naturalPriorityContext 只算「不考虑正在看哪个任务」的原始档位;
  // useViewedPriorityHold 在提交后才把上一个任务的钉住档位并进来 —— 拆成两步
  // 是为了不在渲染期(useMemo)直接改 viewedPriorityHold 模块状态,路由被
  // Suspense/打断时不会提前放行还没真正离开的任务。
  const naturalPriorityContext = useMemo(() => {
    const waiting = new Set<string>(urgentSet);
    for (const [sessionId, kind] of attentionKinds) {
      if (kind === 'awaiting' || kind === 'error') waiting.add(sessionId);
    }
    return sidebarPriorityContext(
      { runningSessionIds, attentionSessionIds: notifications, waitingSessionIds: waiting },
      [...projects.flatMap((project) => project.sessions), ...dialogues, ...unclassified],
      (session) => getRemoteSessionActivity(session.id)?.phase,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- remoteActivityRevision 代表 getRemoteSessionActivity 读到的整表内容
  }, [
    runningSessionIds,
    notifications,
    urgentSet,
    attentionKinds,
    projects,
    dialogues,
    unclassified,
    remoteActivityRevision,
  ]);
  const hasPairedPriority = suppliedPriorityContext != null && priorityHold != null;
  const hold = useViewedPriorityHold(
    viewedPriorityHold,
    viewedIdForSort,
    naturalPriorityContext,
    { project: !hasPairedPriority },
  );
  const derivedPriorityContext = useMemo(
    () => ({
      ...naturalPriorityContext,
      heldPriorityRanks: hold.heldPriorityRanks,
      recentlyViewedAtMs: hold.recentlyViewedAtMs,
    }),
    [naturalPriorityContext, hold],
  );
  const priorityContext = hasPairedPriority ? suppliedPriorityContext : derivedPriorityContext;
  useLayoutEffect(() => {
    if (!hasPairedPriority || !priorityHold) return;
    viewedPriorityHold.prevViewedId = priorityHold.prevViewedId;
    viewedPriorityHold.heldPriorityRanks = priorityHold.heldPriorityRanks;
    viewedPriorityHold.recentlyViewedAtMs = priorityHold.recentlyViewedAtMs;
  }, [hasPairedPriority, priorityHold]);

  // 混排模型(D 期):项目行 / 散排对话 / 对话组统一为顶层条目并按同一口径排序。
  // 这有意推翻旧「Dialogue 固定段在 Projects 之后」的裁决(mainListModel.ts 文件头)。
  const unclassifiedHidden = filter.projects !== 'all';
  const partition = useMemo(
    () => partitionAutomationSessions(
      projects, dialogues, unclassifiedHidden ? [] : unclassified, filter.groupAutomation, scheduleSessionIndex,
    ),
    [projects, dialogues, unclassifiedHidden, unclassified, filter.groupAutomation, scheduleSessionIndex],
  );
  const mixedEntries = useMemo(() => {
    return buildMainListEntries({
      projects: partition.projects,
      dialogues: partition.dialogues,
      automations: partition.automations,
      groupBy: filter.groupBy,
      groupDialogue: filter.groupDialogue,
      sortBy: filter.sortBy,
      projectOrder: filter.projectOrder,
      manualProjectOrder: filter.manualProjectOrder,
      priorityContext,
      notifications,
      scheduleSessionIndex,
    });
  }, [
    partition,
    filter.groupBy,
    filter.groupDialogue,
    filter.sortBy,
    filter.projectOrder,
    filter.manualProjectOrder,
    priorityContext,
    notifications,
    scheduleSessionIndex,
  ]);

  // 顶层条目折叠:最多显示 N 条,超出收起 + 「显示全部 N 项」。与会话同一套
  // 规则(getSessionListCollapseView):始终保留"有需关注会话"的条目、以及包含当前会话的
  // 条目;任何排序/筛选下都生效。
  const entrySessions = getMainListEntrySessions;
  const {
    visibleEntries: visibleMixedEntries,
    isOverflowing: projectsOverflow,
    totalCount: projectsTotal,
  } = getSessionListCollapseView({
    entries: mixedEntries,
    minVisibleCount: getProjectCollapseLimit(),
    showAll: showAllProjects,
    disableCollapse: false,
    isFiltering: false,
    isActiveEntry: (entry) => entrySessions(entry).some((s) => s.id === viewedIdForSort),
    hasAttentionEntry: (entry) => entrySessions(entry).some((s) => notifications.has(s.id)),
  });
  // SortableList 拖拽仍只作用于项目行(手动排序收窄裁决,设计文档 §9.3):
  // 混排下把可见条目切成「连续的项目行 run + 其间的散排条目」,项目 run 内可拖。
  const visibleProjectNodes = visibleMixedEntries
    .filter(
      (entry): entry is Extract<MainListEntry, { kind: 'project' }> => entry.kind === 'project',
    )
    .map((entry) => entry.project);

  // 第一次切到自定义顺序时,必须用切换前的视觉序(recency / priority 混排结果),
  // 不能在 custom+空序重算后再采集——那时项目行已按上游入参序排好,优先级视觉会丢。
  // 可见子集还要 merge 回全量 baseline,避免隐藏项目被甩到末尾。
  const preCustomVisualKeysRef = useRef<string[]>([]);
  if (filter.projectOrder !== 'custom') {
    preCustomVisualKeysRef.current = mixedEntries
      .filter(
        (entry): entry is Extract<MainListEntry, { kind: 'project' }> => entry.kind === 'project',
      )
      .map((entry) => entry.project.projectKey);
  }
  const prevProjectOrderRef = useRef(filter.projectOrder);
  useEffect(() => {
    const previous = prevProjectOrderRef.current;
    prevProjectOrderRef.current = filter.projectOrder;
    if (
      previous === 'custom' ||
      filter.projectOrder !== 'custom' ||
      filter.groupBy !== 'project' ||
      filter.manualProjectOrder.length > 0
    ) {
      return;
    }
    const keys = preCustomVisualKeysRef.current;
    if (keys.length === 0) return;
    filter.setManualProjectOrder(
      snapshotManualProjectOrder(keys, projectKeysForOrderBaseline),
      projectKeysForOrderBaseline,
    );
  }, [filter, projectKeysForOrderBaseline]);
  // 「对话」组折叠:与项目行折叠同级的分组状态(用户裁决:对话组的折叠交互与
  // 项目分组一致,含「收起所有分组」批量操作)。持久化为显示类本地偏好。
  const [dialogueGroupCollapsed, setDialogueGroupCollapsed] = useState<boolean>(() =>
    loadDialogueGroupCollapsed(),
  );
  const setDialogueCollapsed = useCallback((next: boolean) => {
    setDialogueGroupCollapsed(next);
    persistDialogueGroupCollapsed(next);
  }, []);

  // 「展开/收起所有分组」按钮:收起所有 ↔ 展开所有。组层 = 项目行 + 「对话」组行
  // (用户裁决:对话组与项目分组同一套批量折叠),项目侧复用 ProjectNode 折叠状态
  // (collapsed / onCollapseAll / onExpandAll)。
  const hasGroupLayer = visibleMixedEntries.some((entry) => entry.kind !== 'session');
  const hasDialogueGroup = visibleMixedEntries.some((entry) => entry.kind === 'dialogue-group');
  const nestedAutomationEntries = useMemo(
    () => groupAutomationSidebarEntries(partition.automations, { notifications, scheduleSessionIndex }),
    [partition.automations, notifications, scheduleSessionIndex],
  );
  const automationGroups = useMemo(
    () => [...mixedEntries, ...nestedAutomationEntries].flatMap((entry) =>
      entry.kind === 'automation-group' ? [entry.group] : [],
    ),
    [mixedEntries, nestedAutomationEntries],
  );
  const visibleAutomationGroupKeys = useMemo(
    () => [
      ...(partition.automations.length ? [AUTOMATIONS_GROUP_KEY] : []),
      ...automationGroups.map((group) => group.id),
    ],
    [automationGroups, partition.automations.length],
  );
  const legacyAutomationGroupKeys = useMemo(
    () =>
      new Map(
        automationGroups.flatMap((group) =>
          group.legacyId
            ? [[group.id, group.legacyId] as const]
            : [],
        ),
      ),
    [automationGroups],
  );
  const [
    allAutomationGroupsCollapsed,
    setAllAutomationGroupsCollapsed,
    isAutomationGroupCollapsed,
    setAutomationGroupCollapsed,
  ] = useAutomationGroupsCollapsed(
    visibleAutomationGroupKeys,
    filter.groupBy,
    legacyAutomationGroupKeys,
  );
  const allGroupsCollapsed =
    isAllCollapsed &&
    (!hasDialogueGroup || dialogueGroupCollapsed) &&
    allAutomationGroupsCollapsed;
  const foldState: 'collapse-groups' | 'expand-all' | null = (() => {
    if (!hasGroupLayer) return null;
    if (!allGroupsCollapsed) return 'collapse-groups';
    return 'expand-all';
  })();
  const handleFoldAll = useCallback(() => {
    if (foldState === 'collapse-groups') {
      onCollapseAll();
      setDialogueCollapsed(true);
      setAllAutomationGroupsCollapsed(true);
      return;
    }
    // expand-all:全部层级展开(项目行 + 自动任务组 + 对话组)。
    onExpandAll();
    setDialogueCollapsed(false);
    setAllAutomationGroupsCollapsed(false);
  }, [
    foldState,
    onCollapseAll,
    onExpandAll,
    setDialogueCollapsed,
    setAllAutomationGroupsCollapsed,
  ]);
  const foldLabel =
    foldState === 'collapse-groups'
      ? t('ccAgent.sidebar.foldAll.collapseGroups')
      : t('ccAgent.sidebar.foldAll.expandAll');
  const FoldIcon = foldState === 'expand-all' ? ChevronsUpDown : ChevronsDownUp;
  // 散排对话 hover 时右侧的来源标签(与时间排序视图同口径):全部标成「对话」。
  const dialogueSourceLabelMap = useMemo(
    () => buildSessionSourceLabelMap(dialogues, allKnownProjects),
    [dialogues, allKnownProjects],
  );

  // F-PJ-10：即使 projects 因 filter 收窄到空，也要保留段头供用户切回 Filter。
  // 这里用原始 key 全集作为"是否有过任何 project"的判定 — 全部项目都被隐藏时
  // 仍保留段头的 Add Project 入口，用户才能重新选择目录恢复项目。完全没有 project、
  // 未分类与对话 → 整段不渲染。(早退必须在全部 hooks 之后——rules of hooks。)
  // AWB 产品模式下项目从本段头的新建入口导入；空项目态也必须露出段头和 +。
  if (
    !awbRequireRemoteWorkspace() &&
    allProjectKeysForOrder.length === 0 &&
    unclassified.length === 0 &&
    dialogues.length === 0 &&
    !filter.isFilterActive
  ) {
    return null;
  }

  const renderProjectNode = (project: ProjectNodeData): ReactNode => (
    <ProjectNode
      key={project.projectKey}
      project={project}
      statusFilter={filter.status}
      isCollapsed={collapsed.has(project.projectKey)}
      collapsedAttentionTone={
        collapsed.has(project.projectKey) ? collapsedAttentionToneFor(project.sessions) : null
      }
      parentSectionCollapsed={isSectionCollapsed}
      // Unrelated projects keep an undefined selection prop across navigation,
      // so ProjectNode's memo need not rebuild every session list on a click.
      activeSessionId={
        project.sessions.some((session) => session.id === activeSessionId)
          ? activeSessionId
          : undefined
      }
      runningSessionIds={runningSessionIds}
      attachedSessionIds={attachedSessionIds}
      notifications={notifications}
      scheduleSessionIndex={scheduleSessionIndex}
      selectedSessionIds={selectedSessionIds}
      disableSessionCollapse={disableSessionCollapse}
      onToggle={onToggleProject}
      isProjectPinned={false}
      onToggleProjectPin={onToggleProjectPin}
      onRenameProject={onRenameProject}
      onRemoveFromSidebar={onRemoveFromSidebar}
      onDeleteProject={onDeleteProject}
      onSessionClick={onSessionClick}
      onAction={onAction}
      onRename={onRename}
      onTogglePin={onTogglePin}
      onMoveSession={onMoveSession}
      projectOptions={projectOptions}
      onScheduleAction={onScheduleAction}
      sessionVariant={mainSessionVariant}
      onCreateInProject={onCreateInProject}
      onOpenConversationSearch={onOpenConversationSearch}
      onOpenInExplorer={onOpenInExplorer}
      onLinkCodexProject={onLinkCodexProject}
      linkingCodexProject={linkingCodexProject === project.projectKey}
      onBrowseFiles={onBrowseFiles}
      onArchiveAll={onArchiveAll}
    />
  );

  // 散排任务行 / 自动任务组 / 「对话」组行。散排行与自动任务组带来源标签(hover);对话组行 = 可折叠的
  // 分组头 + 组内会话(折叠上限与对话段旧口径一致)。
  const renderNonProjectEntry = (entry: MainListEntry): ReactNode => {
    if (entry.kind === 'session' || entry.kind === 'automation-group') {
      return (
        <SessionEntryRows
          key={entry.kind === 'session' ? entry.session.id : `automation-group:${entry.group.id}`}
          entries={[entry]}
          activeSessionId={activeSessionId}
          runningSessionIds={runningSessionIds}
          attachedSessionIds={attachedSessionIds}
          notifications={notifications}
          selectedSessionIds={selectedSessionIds}
          onSessionClick={onSessionClick}
          onAction={onAction}
          onRename={onRename}
          onTogglePin={onTogglePin}
          onMoveSession={onMoveSession}
          projectOptions={projectOptions}
          onScheduleAction={onScheduleAction}
          automationGroupCollapsed={isAutomationGroupCollapsed}
          onAutomationGroupCollapsedChange={setAutomationGroupCollapsed}
          sourceLabelMap={dialogueSourceLabelMap}
          sessionVariant={mainSessionVariant}
          // 混排下每条散排对话各是一个单条列表,若都补顶线,会与上一行的底线叠成
          // 两根横线(2026-08-12 实机反馈)。底线已覆盖行间分割,这里只关顶线。
          showFirstDivider={false}
        />
      );
    }
    if (entry.kind === 'dialogue-group' || entry.kind === 'automations-group') {
      const automation = entry.kind === 'automations-group';
      const collapsed = automation ? isAutomationGroupCollapsed(AUTOMATIONS_GROUP_KEY) : dialogueGroupCollapsed;
      const actionSessions = filter.groupAutomation
        ? dialogueActionSessions.filter((session) => !getAutomationSidebarGroupInfo(session, scheduleSessionIndex))
        : dialogueActionSessions;
      return (
        <DialogueGroupNode
          key={entry.kind}
          automation={automation}
          sessions={entry.sessions}
          collapsed={collapsed}
          attentionTone={automation && collapsed ? collapsedAttentionToneFor(entry.sessions) : null}
          onToggle={() => automation
            ? setAutomationGroupCollapsed(AUTOMATIONS_GROUP_KEY, !isAutomationGroupCollapsed(AUTOMATIONS_GROUP_KEY))
            : setDialogueCollapsed(!dialogueGroupCollapsed)}
          automationGroupCollapsed={isAutomationGroupCollapsed}
          onAutomationGroupCollapsedChange={setAutomationGroupCollapsed}
          headerMenu={!automation && (
            <DialogueGroupMenu
              statusFilter={filter.status}
              onSearch={() => onSearchDialogues(actionSessions)}
              onArchiveAll={() => onArchiveAllDialogues(actionSessions)}
            />
          )}
          onCreateDialogue={onCreateDialogue}
          isCreateDisabled={isCreateDialogueDisabled}
          dialogueStatus={filter.status}
          onDialogueStatusChange={filter.setStatus}
          parentSectionCollapsed={isSectionCollapsed}
          disableSessionCollapse={disableSessionCollapse}
          activeSessionId={activeSessionId}
          runningSessionIds={runningSessionIds}
          attachedSessionIds={attachedSessionIds}
          notifications={notifications}
          scheduleSessionIndex={scheduleSessionIndex}
          selectedSessionIds={selectedSessionIds}
          onSessionClick={onSessionClick}
          onAction={onAction}
          onRename={onRename}
          onTogglePin={onTogglePin}
          onMoveSession={onMoveSession}
          projectOptions={projectOptions}
          onScheduleAction={onScheduleAction}
          sessionVariant={mainSessionVariant}
        />
      );
    }
    return null;
  };

  return (
    <div className="flex flex-col gap-0.5 w-full">
      {/* Section Title — 左侧标题 + 段级收起箭头；右侧保留 ProjectNode 全部折叠 + Filter。
          pr-0：与下方 cells 子容器一样依赖 scrollbar-gutter:stable 预留 12px，
          按钮组右边自然对齐 cell 右边。 */}
      <div className="group/sidebar-header flex h-6 items-center justify-between pr-0 pl-6">
        {/* 段标题:淡灰(text-tertiary,对齐 Codex 的低对比栏目标题;2026-07 用户定稿,
            取代原 msg-assistant-text 深色),点击标题即可收起/展开整段(与右侧 hover
            箭头同一行为,标题是更大的点击目标)。 */}
        <div className="flex min-w-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setIsSectionCollapsed((value) => !value)}
            aria-expanded={!isSectionCollapsed}
            className="text-sm font-medium text-[var(--sidebar-list-muted)] transition-colors hover:text-[var(--sidebar-nav-text)]"
          >
            {/* D 期改名:本段已是项目+对话的混排主列表,段头叫「全部任务」。 */}
            {t('ccAgent.sidebar.allSessions')}
          </button>
          <div className={HEADER_HOVER_ACTION_CLASS}>
            <Tip text={sectionToggleLabel} side="bottom">
              <button
                type="button"
                onClick={() => setIsSectionCollapsed((value) => !value)}
                aria-label={sectionToggleLabel}
                aria-expanded={!isSectionCollapsed}
                className={cn(
                  'flex h-5 w-5 shrink-0 items-center justify-center rounded-md',
                  // 无灰底 hover(2026-07 用户定稿):纯色加深反馈,与段标题一致。
                  'text-[var(--sidebar-list-muted)]',
                  'transition-colors hover:text-[var(--sidebar-nav-text)]',
                )}
              >
                <SectionToggleIcon size={13} strokeWidth={2} />
              </button>
            </Tip>
          </div>
        </div>
        {/* 右侧工具组：ProjectNode Toggle All → Filter → New Project
            -mt-px：h-7 按钮在 h-6 行里中心对齐时视觉偏低，上移 1px 与 "Projects" 文字
            视觉中线对齐 */}
        {/* 右侧:hover 才浮现的工具组(远程机器切换入口已移到侧栏顶部固定行,不在段头)。 */}
        <div className="flex items-center gap-0.5 -mt-px">
          <div className="flex items-center gap-0.5 -mt-px">
            {/* 「展开/收起所有分组」:收起所有 ↔ 展开所有,tooltip 提示下一步动作。 */}
            {!isSectionCollapsed && foldState !== null && (
              <div className={HEADER_HOVER_ACTION_CLASS}>
                <Tip text={foldLabel} side="bottom">
                  <button
                    type="button"
                    onClick={handleFoldAll}
                    disabled={projectNodesToggleDisabled}
                    aria-label={foldLabel}
                    className={cn(
                      'flex h-7 w-7 items-center justify-center rounded-md',
                      'text-[var(--sidebar-list-muted)]',
                      'transition-colors hover:text-[var(--sidebar-nav-text)]',
                      'disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent',
                    )}
                  >
                    <FoldIcon size={14} strokeWidth={2} />
                  </button>
                </Tip>
              </div>
            )}
            {/* F-PJ-10：Filter Popover 入口。allKnownProjects 是未过滤前的 Project 全集。 */}
            {/* 在看已归档任务时设置按钮常驻(带点),否则跟随段头 hover 出现。 */}
            <div className={filter.status === 'archived' ? undefined : HEADER_HOVER_ACTION_CLASS}>
              <SidebarFilterPopover
                filter={filter}
                allKnownProjects={allKnownProjects}
              />
            </div>
            {/* ＋ 菜单：空白项目、本机目录上传、SSH 远程目录。 */}
            {(onCreateEmptyProject || onCreateProject || onAddRemoteProject) && (
              <div className={HEADER_HOVER_ACTION_CLASS}>
                <DropdownMenu>
                  <Tip text={t('ccAgent.sidebar.newProject')} side="bottom">
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        aria-label={t('ccAgent.sidebar.newProject')}
                        className={cn(
                          'flex h-7 w-7 items-center justify-center rounded-md',
                          'text-[var(--sidebar-list-muted)]',
                          'transition-colors hover:text-[var(--sidebar-nav-text)]',
                        )}
                      >
                        <Plus size={14} strokeWidth={2} />
                      </button>
                    </DropdownMenuTrigger>
                  </Tip>
                  <DropdownMenuContent
                    align="end"
                    sideOffset={4}
                    className="min-w-[180px] overflow-hidden"
                  >
                    {onCreateEmptyProject && (
                      <DropdownMenuItem onClick={onCreateEmptyProject} className={MENU_ITEM_CLASS}>
                        <Plus size={14} strokeWidth={1.8} className="shrink-0 text-[var(--cmd-palette-item-meta)]" />
                        <span className="truncate">{t('ccAgent.sidebar.blankProject.title')}</span>
                      </DropdownMenuItem>
                    )}
                    {onCreateProject && (
                      <DropdownMenuItem onClick={onCreateProject} className={MENU_ITEM_CLASS}>
                        <FolderOpen
                          size={14}
                          strokeWidth={1.8}
                          className="shrink-0 text-[var(--cmd-palette-item-meta)]"
                        />
                        <span className="truncate">
                          {t('ccAgent.sidebar.addProjectLocal', { defaultValue: '打开文件夹' })}
                        </span>
                      </DropdownMenuItem>
                    )}
                    {onAddRemoteProject && (
                      <DropdownMenuItem onClick={onAddRemoteProject} className={MENU_ITEM_CLASS}>
                        <Cloud
                          size={14}
                          strokeWidth={1.8}
                          className="shrink-0 text-[var(--cmd-palette-item-meta)]"
                        />
                        <span className="truncate">
                          {t('ccAgent.sidebar.addProjectRemote', { defaultValue: '远程连接' })}
                        </span>
                      </DropdownMenuItem>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 段级收起走 SectionCollapse 高度动画；项目列表「显示全部」在收起动画结束后复位。 */}
      <SectionCollapse collapsed={isSectionCollapsed}>
        {/* Projects Tree — padding [4,0,0,12], gap 4
            pr-0：右侧依赖 scroll body 的 scrollbar-gutter:stable 预留 12px，
            与左 pl-3 视觉对称；全局滚动条已收窄到 12px 与 pl-3 等宽。 */}
        <div className="relative flex flex-col gap-1 pt-1 pr-0 pl-3">
          <UnclassifiedSection
            sessions={partition.unclassified}
            hidden={unclassifiedHidden}
            activeSessionId={activeSessionId}
            runningSessionIds={runningSessionIds}
            attachedSessionIds={attachedSessionIds}
            notifications={notifications}
            scheduleSessionIndex={scheduleSessionIndex}
            selectedSessionIds={selectedSessionIds}
            onSessionClick={onSessionClick}
            onAction={onAction}
            onRename={onRename}
            onTogglePin={onTogglePin}
            onMoveSession={onMoveSession}
            projectOptions={projectOptions}
            onScheduleAction={onScheduleAction}
            sessionVariant={mainSessionVariant}
          />
          {/* 混排渲染(D / E 期):
              - 自定义项目顺序:模型保证项目行连续在前 → 项目段整体走 SortableList 可拖,
                其后是散排对话 / 对话组。折叠+溢出时禁用拖拽(PR #246 review 同款),
                点「显示全部」展开为完整列表后再拖。
              - 其它排序:项目行与散排对话按排序口径交错,不可拖(拖动意图请先切
                「自定义项目顺序」;旧「随手一拖自动切 manual」在交错列表上会产生歧义落点,
                D 期收窄)。 */}
          {customProjectOrder ? (
            <>
              <SortableList
                items={visibleProjectNodes}
                getId={getProjectId}
                onReorder={handleReorder}
                disabled={!projectDragEnabled || (projectsOverflow && !showAllProjects)}
                reducedMotion={reducedMotion}
                handle={MANUAL_PROJECT_SORT_HANDLE}
                filter={MANUAL_PROJECT_SORT_FILTER}
                className="flex flex-col gap-1"
                renderItem={(project) => renderProjectNode(project)}
              />
              {visibleMixedEntries
                .filter((entry) => entry.kind !== 'project')
                .map((entry) => renderNonProjectEntry(entry))}
            </>
          ) : (
            <div className="flex flex-col gap-1">
              {visibleMixedEntries.map((entry) =>
                entry.kind === 'project'
                  ? renderProjectNode(entry.project)
                  : renderNonProjectEntry(entry),
              )}
            </div>
          )}
          {projectsOverflow && (
            <button
              type="button"
              className={cn(
                'flex h-6 w-full items-center justify-center rounded-full px-2 text-xs font-normal',
                'text-[var(--cmd-palette-item-meta)] transition-colors hover:bg-sidebar-item-hover hover:text-foreground',
                'focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]',
              )}
              onClick={() => setShowAllProjects(true)}
            >
              {t('ccAgent.sidebar.showAllSessions', { count: projectsTotal })}
            </button>
          )}
        </div>
      </SectionCollapse>
    </div>
  );
}

/**
 * DialogueGroupNode — 「对话」组行(D 期,「对话归为一组」开启时)。
 * 视觉与交互与 ProjectNode 表头**同款**(2026-08-12 用户裁决:对话组的分组 UI、
 * 交互与自动收起逻辑都与项目分组一致):h-8 药丸 hover 行、15px 图标、meta 灰文字、
 * 标题右侧 hover 渐显展开箭头;组内会话折叠上限同项目内会话
 * (getProjectSessionCollapseLimit)。折叠状态受控(父层持久化),并纳入
 * 「收起所有分组」的批量收起/展开。
 * 标题「对话」是归属分类名(task-and-conversation-naming §2.3)。
 */
function DialogueGroupNode({
  automation,
  attentionTone,
  automationGroupCollapsed,
  onAutomationGroupCollapsedChange,
  sessions,
  collapsed,
  onToggle,
  headerMenu,
  onCreateDialogue,
  isCreateDisabled,
  dialogueStatus,
  onDialogueStatusChange,
  parentSectionCollapsed,
  disableSessionCollapse,
  activeSessionId,
  runningSessionIds,
  attachedSessionIds,
  notifications,
  scheduleSessionIndex,
  selectedSessionIds,
  onSessionClick,
  onAction,
  onRename,
  onTogglePin,
  onMoveSession,
  projectOptions,
  onScheduleAction,
  sessionVariant,
}: {
  automation: boolean;
  attentionTone: ReturnType<typeof resolveCollapsedProjectAttentionTone>;
  automationGroupCollapsed: (id: string) => boolean;
  onAutomationGroupCollapsedChange: (id: string, collapsed: boolean) => void;
  sessions: Session[];
  collapsed: boolean;
  onToggle: () => void;
  /** 组头右键菜单内容。 */
  headerMenu?: ReactNode;
  /** 组头右侧的新建入口(与项目行 SquarePen 等位):新建不绑项目的对话任务。 */
  onCreateDialogue: () => void;
  isCreateDisabled: boolean;
  /** 与「整理侧边栏」同一份全局 filter.status,组头放一个快捷入口。 */
  dialogueStatus: UseSidebarFilterReturn['status'];
  onDialogueStatusChange: UseSidebarFilterReturn['setStatus'];
  parentSectionCollapsed: boolean;
  disableSessionCollapse: boolean;
  activeSessionId?: string;
  runningSessionIds: ReadonlySet<string>;
  attachedSessionIds: ReadonlySet<string>;
  notifications: ReadonlySet<string>;
  scheduleSessionIndex: ReadonlyMap<string, AutomationScheduleSessionInfo>;
  selectedSessionIds?: ReadonlySet<string>;
  onSessionClick: SessionClickHandler;
  onAction: (id: string, action: 'delete' | 'archive' | 'archive-now' | 'unarchive') => void;
  onRename: (id: string, title: string) => void;
  onTogglePin: (id: string, currentlyPinned: boolean) => void;
  onMoveSession?: (id: string, target: SessionMoveTarget) => void;
  projectOptions?: readonly FolderPickerOption[];
  onScheduleAction: (group: AutomationSessionGroup, action: AutomationScheduleAction) => void;
  sessionVariant: 'text' | 'list';
}) {
  const { t } = useTranslation();
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const restoreHeaderFocusOnClose = useRef(false);
  // 与 ProjectNode 同款:标题右侧 hover 渐显的展开/收起指示箭头。
  const Chevron = collapsed ? ChevronRight : ChevronDown;
  const GroupIcon = automation ? Timer : MessagesSquare;
  return (
    <div className="relative flex w-full select-none flex-col" data-no-drag>
      {/* 段头:与 ProjectNode Header 同款规格(h-8 药丸 hover / pl-3 pr-1 /
          gap-2.5 / 15px 图标 / meta 灰 font-normal),仅图标换 MessagesSquare、
          菜单内容由调用方提供，固定分类不继承项目专属操作。 */}
      <div
        ref={headerRef}
        role="button"
        tabIndex={0}
        aria-expanded={!collapsed}
        onClick={onToggle}
        onContextMenu={
          headerMenu ? (event) => {
            event.preventDefault();
            event.stopPropagation();
            setMenuPos({ x: event.clientX, y: event.clientY });
          } : undefined
        }
        onKeyDown={(e) => {
          if (headerMenu && (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) {
            e.preventDefault();
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            setMenuPos({ x: rect.left, y: rect.bottom });
          } else if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onToggle();
          }
        }}
        className={cn(
          'group flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-full pl-3 pr-1',
          'text-sm font-normal text-[var(--sidebar-list-muted)]',
          'transition-colors hover:bg-sidebar-item-hover',
        )}
      >
        <GroupIcon
          size={15}
          strokeWidth={1.8}
          className="shrink-0 text-[var(--sidebar-list-muted)]"
        />
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate">
            {t(automation ? 'ccAgent.layout.automations' : 'ccAgent.sidebar.dialogues')}
          </span>
          {attentionTone && <SidebarRightStatusIndicator kind={attentionTone} isActive={false} />}
          <Chevron
            size={13}
            strokeWidth={2}
            aria-hidden
            className="shrink-0 text-[var(--cmd-palette-item-meta)] opacity-0 transition-opacity duration-[120ms] group-hover:opacity-100"
          />
        </div>
        {/* 悬浮工具组:与 ProjectNode Header 同款——常态隐藏,hover 整行淡入。
            对话组没有项目那套 More 菜单,只保留新建(SquarePen,与项目行等位)。
            AWB 产品模式关闭无工作区对话时整个入口不渲染(与 rail 面板同口径)。 */}
        {!automation && <div
          className={cn(
            'flex shrink-0 items-center gap-0.5',
            'opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100',
          )}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <DialogueStatusMenu
              status={dialogueStatus}
              onStatusChange={onDialogueStatusChange}
              buttonClassName="size-5"
              iconSize={13}
            />
          </div>
          {!awbHideDialogueEntry() && (
          <Tip text={t('ccAgent.sidebar.newDialogue')}>
            <button
              type="button"
              aria-label={t('ccAgent.sidebar.newDialogue')}
              disabled={isCreateDisabled}
              onClick={(e) => {
                e.stopPropagation();
                if (!isCreateDisabled) onCreateDialogue();
              }}
              onPointerDown={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
              className={cn(
                'flex size-5 shrink-0 items-center justify-center rounded-md',
                'text-sidebar-action-icon hover:text-foreground',
                'hover:bg-sidebar-item-hover focus:outline-none',
                'disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent',
              )}
            >
              <SquarePen size={14} strokeWidth={2} />
            </button>
          </Tip>
          )}
        </div>}
      </div>
      {/* 组内会话:与 ProjectNode 的会话区同款容器(gap / pt、list 缩进)
          与同一份折叠上限(getProjectSessionCollapseLimit)。 */}
      <SectionCollapse collapsed={collapsed} data-no-drag>
        <div
          className={cn(
            'flex flex-col gap-0.5 pt-0.5 pr-0',
            sessionVariant === 'list' ? 'pl-2' : 'pl-0',
          )}
        >
          <SessionEntryList
            sessions={sessions}
            activeSessionId={activeSessionId}
            runningSessionIds={runningSessionIds}
            attachedSessionIds={attachedSessionIds}
            notifications={notifications}
            scheduleSessionIndex={scheduleSessionIndex}
            automationGroupCollapsed={automationGroupCollapsed}
            onAutomationGroupCollapsedChange={onAutomationGroupCollapsedChange}
            selectedSessionIds={selectedSessionIds}
            onSessionClick={onSessionClick}
            onAction={onAction}
            onRename={onRename}
            onTogglePin={onTogglePin}
            onMoveSession={onMoveSession}
            projectOptions={projectOptions}
            onScheduleAction={onScheduleAction}
            indented
            collapsible
            collapseLimit={getProjectSessionCollapseLimit()}
            disableCollapse={disableSessionCollapse}
            sectionCollapsed={parentSectionCollapsed || collapsed}
            sessionVariant={sessionVariant}
          />
        </div>
      </SectionCollapse>
      {headerMenu && (
        <DropdownMenu
          open={menuPos !== null}
          onOpenChange={(open) => { if (!open) setMenuPos(null); }}
        >
          <DropdownMenuTrigger asChild>
            <span
              aria-hidden
              style={{
                position: 'fixed', left: menuPos?.x ?? 0, top: menuPos?.y ?? 0,
                width: 0, height: 0, pointerEvents: 'none',
              }}
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            sideOffset={2}
            className="min-w-[160px]"
            onEscapeKeyDown={() => { restoreHeaderFocusOnClose.current = true; }}
            onCloseAutoFocus={(event) => {
              // The Radix trigger only anchors the right-click coordinates.
              // Return to the header if an action only showed a toast. Preserve
              // focus already claimed by search, a dialog or an outside target.
              event.preventDefault();
              if (restoreHeaderFocusOnClose.current || document.activeElement === document.body) {
                headerRef.current?.focus();
              }
              restoreHeaderFocusOnClose.current = false;
            }}
            onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); }}
          >
            {headerMenu}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}
