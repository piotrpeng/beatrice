/**
 * Team 模式整页布局（router 里与 MainLayout 平级）：左侧导航照 Multica，中间是当前页面。
 * 右侧属性栏由页面自己通过 `<TeamPage aside={...}>` 放。
 *
 * 左上角的「收起侧栏 + 菜单」用 Solo 同一个 ChromeActions，Ctrl/⌘B 同样收起导航。收起后按钮和一个只显示头像的
 * 切换器浮在页面标题行左端，`<main>` 上的 `--team-chrome-inset` 给出这段占的宽度，页面标题行据此让位。
 *
 * 窗口窄于 1100px 时导航最宽只占 240px（只在 Team 里：收件箱、任务详情是两栏，主区要留够）。
 *
 * 「置顶」区在 PinnedNav.tsx：照 Multica app-sidebar 画类型图标、悬停取消置顶、超过 5 项折叠、能拖着排序，松手就按新顺序存（PUT /pins/reorder）。
 * 「对话」行带未读数；「新建任务」有没提交的草稿时图标上亮小圆点；导航滚动区能滚的那一侧边缘渐隐。
 */
import {
  BarChart3,
  BookOpenText,
  Bot,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  CircleUser,
  FolderKanban,
  Inbox,
  ListTodo,
  MessageSquare,
  Settings,
  SquarePen,
  Target,
  Users,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type CSSProperties, type MouseEventHandler, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';

import { ChromeActions } from '@/components/layout/ChromeActions';
import { CHROME_ACTIONS_GEOMETRY } from '@/components/layout/chromeActionsGeometry';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { SidebarQuotaEntry } from '@/components/sidebar/SidebarQuotaEntry';
import { UpdateNoticeDialog } from '@/components/UpdateNoticeDialog';
import { InterruptedTasksResumeDialog } from '@/features/cc-agent/InterruptedTasksResumeDialog';
import { FloatingUpdateBanner, UpdateBanner } from '@/components/sidebar/UpdateBanner';
import { UserInfoSection } from '@/components/sidebar/UserInfoSection';
import { WindowControls } from '@/components/title-bar/WindowControls';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { SectionCollapse } from '@/features/cc-agent/sidebar/SectionCollapse';
import { SessionOrdinalBadgeKbd } from '@/features/cc-agent/sidebar/sessionOrdinalBadges';
import { useAuth } from '@/contexts/AuthContext';
import { useAppShortcut, useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { useSidebarResize } from '@/hooks/useSidebarResize';
import { useUpdateNotice } from '@/hooks/useUpdateNotice';
import { readPanelCollapsed, writePanelCollapsed } from '@/layout/collapsePrefs';
import { TruncatedTooltip } from '@/components/ui/truncated-tooltip';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';

import { teamApi } from './api';
import { QuickChatBar, useQuickChatRecents } from '@/components/layout/QuickChatBar';
import { CHAT_LAUNCHER_CLEARANCE, FloatingChat, TeamQuickChatActions } from './chat/FloatingChat';
import { useFloatingChatVisible } from './chat/floatingChatStore';
import { NavigationProgress } from './components/motion';
import { useChatUnread } from './chat/useChatUnread';
import { useTeamWindowForeground } from './useTeamWindowForeground';
import { chatApi } from './chat/model';
import { useContextMenu } from './components/contextMenu';
import { teamQueryClient } from './query/client';
import { applyChatReadReceipt } from './query/realtime';
import { patchPins, refreshPins, usePinList } from './query/pins';
import { TeamQueryProvider } from './query/TeamQueryProvider';
import { useHasIssueDraft } from './issues/draftStore';
import { ModeSwitcher } from './ModeSwitcher';
import { GuestSpace } from './guests/GuestSpace';
import { saveRoute, teamMode } from './modeStore';
import { SpaceCatalogProvider } from './issues/catalog';
import { SKIP_ROUTE_MEMORY, teamPath, useTeamSpaceId } from './nav';
import { NAV_ROW_ACTIVE_CLASS, NAV_ROW_CLASS, TeamNavLink, UnreadBadge } from './NavBits';
import { needsOnboarding, ONBOARDING_PATH } from './onboarding/onboardingCommon';
import { pinPath, PinnedList, type TeamPinItem } from './PinnedNav';
import { NewIssueDialog, TeamSearch } from './search/TeamSearch';
import { loadTeamMe } from './useTeamMe';
import { useTeamGlobalShortcuts, useTeamShortcut } from './useTeamShortcut';
import { useTeamSpaces } from './useTeamSpaces';
import { useNarrowWindow } from './useNarrowWindow';
import { useScrollFade } from './useScrollFade';
import { TeamDeepLinkHost } from './TeamDeepLinkHost';

interface NavItem {
  page: string;
  label: string;
  icon: LucideIcon;
}

export const TEAM_NAV: { group: string | null; items: NavItem[] }[] = [
  {
    group: null,
    items: [
      { page: 'inbox', label: 'inbox', icon: Inbox },
      { page: 'my-issues', label: 'myIssues', icon: CircleUser },
      { page: 'chat', label: 'chat', icon: MessageSquare },
    ],
  },
  {
    group: 'work',
    items: [
      { page: 'goals', label: 'goals', icon: Target },
      { page: 'issues', label: 'issues', icon: ListTodo },
      { page: 'projects', label: 'projects', icon: FolderKanban },
      { page: 'autopilots', label: 'autopilots', icon: Zap },
    ],
  },
  {
    group: 'aiTeam',
    items: [
      { page: 'employees', label: 'employees', icon: Bot },
      { page: 'squads', label: 'squads', icon: Users },
      { page: 'skills', label: 'skills', icon: BookOpenText },
    ],
  },
];

export const TEAM_NAV_FOOTER: NavItem[] = [{ page: 'usage', label: 'usage', icon: BarChart3 }];

/** 设置不在侧栏里（入口是左下角账号卡），搜索里仍能跳过去：打开设置页、选中这个团队空间 */
const SETTINGS_PAGE: NavItem = { page: 'settings', label: 'settings', icon: Settings };

function NavRow({ to, icon: Icon, label, count = 0, draggable, onContextMenu }: { to: string; icon: LucideIcon; label: string; count?: number; draggable?: boolean; onContextMenu?: MouseEventHandler<HTMLAnchorElement> }) {
  return (
    <TruncatedTooltip content={label} side="right">
      <TeamNavLink to={to} draggable={draggable} onContextMenu={onContextMenu}>
        {({ isActive }) => (
          <>
            <Icon size={15} strokeWidth={1.8} className="shrink-0" />
            <span data-truncated-text className="min-w-0 flex-1 truncate">{label}</span>
            <UnreadBadge count={count} inverted={isActive} />
          </>
        )}
      </TeamNavLink>
    </TruncatedTooltip>
  );
}

const GROUPS_KEY = 'team.nav.closedGroups.v1';

/** 窄窗口：导航让出宽度给两栏页面 */
const NARROW_NAV_WIDTH = 240;
/** 收起时顶栏上那个只显示头像的切换器：28px 按钮 + 4px 间距 */
const COMPACT_SWITCHER_WIDTH = 32;


function readStored<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

function writeStored(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 存不下只影响下次打开时的展开状态
  }
}

/** 导航收起（Solo 同款按钮、Ctrl/⌘B、mac 菜单「切换侧边栏」）；和 Solo 侧栏共用一份收起状态，切模式时侧栏不变样。 */
function useNavCollapsed(): [boolean, () => void] {
  const [collapsed, setCollapsed] = useState(() => readPanelCollapsed('session-list', {}, false));
  const toggle = useCallback(() => {
    setCollapsed((prev) => {
      writePanelCollapsed('session-list', {}, !prev);
      return !prev;
    });
  }, []);
  // 富文本编辑器里的 Ctrl/⌘B 留给加粗
  useAppShortcut('toggle-sidebar', (e) => {
    if ((e.target as HTMLElement | null)?.isContentEditable) return false;
    toggle();
    return true;
  });
  useEffect(
    () => window.electronAPI?.onApplicationMenuCommand?.((command) => command === 'toggle-sidebar' && toggle()),
    [toggle],
  );
  return [collapsed, toggle];
}

/** 分组标题点一下收起（照 Solo 侧栏「置顶」段头）；收起的分组本机记住。 */
function useClosedGroups(): [Set<string>, (group: string) => void] {
  const [closed, setClosed] = useState(() => new Set(readStored<string[]>(GROUPS_KEY, [])));
  const toggle = useCallback((group: string) => {
    setClosed((prev) => {
      const next = new Set(prev);
      if (!next.delete(group)) next.add(group);
      writeStored(GROUPS_KEY, [...next]);
      return next;
    });
  }, []);
  return [closed, toggle];
}

function NavGroup({
  label,
  closed,
  onToggle,
  current,
  count,
  children,
}: {
  label: string;
  closed: boolean;
  onToggle: () => void;
  /** 当前页在这个分组里时是它的名字：收起后标题换成选中样式，右侧写出当前页，看得出自己在哪 */
  current?: string;
  /** 给了就是「置顶」这类可数的段：悬停整条高亮，右侧悬停时显示条数（照 Multica 置顶段头） */
  count?: number;
  children: ReactNode;
}) {
  const Chevron = closed ? ChevronRight : ChevronDown;
  const marked = closed && !!current;
  return (
    <div>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={!closed}
        className={cn(
          'group/nav-group flex h-6 w-full items-center gap-1 rounded-full px-3 text-sm font-medium leading-5 transition-colors',
          marked
            ? NAV_ROW_ACTIVE_CLASS
            : 'text-[var(--sidebar-list-muted)] hover:text-[var(--sidebar-nav-text)]',
          count !== undefined && !marked && 'hover:bg-sidebar-item-hover',
        )}
      >
        {label}
        {/* 箭头和 Solo 侧栏的段头一样，鼠标移上去 / 键盘聚焦才出现 */}
        <Chevron
          size={13}
          strokeWidth={2}
          aria-hidden
          className="shrink-0 opacity-0 transition-opacity group-hover/nav-group:opacity-100 group-focus-visible/nav-group:opacity-100"
        />
        {/* 名字不进按钮的可访问名，「工作」按钮叫什么不随当前页变 */}
        {marked && (
          <span aria-hidden className="ml-auto min-w-0 truncate font-normal">
            {current}
          </span>
        )}
        {count !== undefined && !marked && (
          <span aria-hidden className="ml-auto text-xs font-normal tabular-nums opacity-0 transition-opacity group-hover/nav-group:opacity-100">
            {count}
          </span>
        )}
      </button>
      <SectionCollapse collapsed={closed}>
        <div className="space-y-0.5 pt-1">{children}</div>
      </SectionCollapse>
    </div>
  );
}

const NO_PINS: TeamPinItem[] = [];

function useTeamPins(spaceId: string): { pins: TeamPinItem[]; reorder: (ids: string[]) => void; unpin: (id: string) => void } {
  const pins = usePinList(spaceId).data ?? NO_PINS;
  // 保存的视图改名 / 删除、置顶的任务改状态、项目改图标，都由实时同步失效这份缓存（见 query/realtime.ts）
  /** 拖完先按新顺序显示，再存（照 Multica useReorderPins：位置写成 1..n）；存不上就按服务端的重取 */
  const reorder = useCallback(
    (ids: string[]) => {
      patchPins(spaceId, (prev) => ids.map((id) => prev.find((p) => p.id === id)).filter((p): p is TeamPinItem => !!p));
      teamApi
        .put(`/team/v1/spaces/${encodeURIComponent(spaceId)}/pins/reorder`, { items: ids.map((id, i) => ({ id, position: i + 1 })) })
        .catch(() => void refreshPins(spaceId));
    },
    [spaceId],
  );
  /** 先从侧栏摘掉，再删（照 Multica useDeletePin）；删不掉就按服务端的重取 */
  const unpin = useCallback(
    (id: string) => {
      patchPins(spaceId, (prev) => prev.filter((p) => p.id !== id));
      teamApi.del(`/team/v1/pins/${encodeURIComponent(id)}`).catch(() => void refreshPins(spaceId));
    },
    [spaceId],
  );
  return { pins, reorder, unpin };
}

export function TeamLayout() {
  return (
    <TeamQueryProvider>
      {/* Team 模式下 MainLayout 不挂载：深链（含冷启动缓存的那条）由这里接 */}
      <TeamDeepLinkHost />
      {/* 团队字典挂在外壳上：所有页面、侧栏、浮动对话按 id 取名字、头像都从这一份来，页面不再自己包 */}
      <TeamSpaceShell />
    </TeamQueryProvider>
  );
}

function TeamSpaceShell() {
  const spaceId = useTeamSpaceId();
  const spaces = useTeamSpaces();
  const entry = spaces.spaces.find((space) => space.id === spaceId);
  if (entry?.role === 'guest') return <GuestSpace key={spaceId} space={entry} spaces={spaces} />;
  return <SpaceCatalogProvider><TeamShell /></SpaceCatalogProvider>;
}


/**
 * 记住在这个团队空间里看到哪了，切走再切回、重开桌面都回到这里。
 * 删任务后的落点带 SKIP_ROUTE_MEMORY，不记（不然会记成任务列表，切回来不是收件箱）。
 * 未知子路由的兜底跳转：这里先记下未知地址，紧接着兜底跳去收件箱，记录被收件箱覆盖。
 */
export function useRememberTeamRoute(ownerId: string | null, spaceId: string): void {
  const { pathname, search, state } = useLocation();
  const skip = !!(state as Partial<typeof SKIP_ROUTE_MEMORY> | null)?.skipRouteMemory;
  useEffect(() => {
    if (!skip) saveRoute(ownerId, teamMode(spaceId), `${pathname}${search}`);
  }, [ownerId, spaceId, pathname, search, skip]);
}

function TeamShell() {
  const { t } = useTranslation('team');
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const { dataOwnerId, user } = useAuth();
  const spaceId = useTeamSpaceId();
  const spaces = useTeamSpaces();
  const { pins, reorder: reorderPins, unpin: unpinPin } = useTeamPins(spaceId);
  const [collapsed, toggleCollapsed] = useNavCollapsed();
  // 宽度和 Solo 侧栏共用（同一个存档、同一套上下限），拖哪边两边一起变
  const { width: savedWidth, isDragging, handleDragStart, resetWidth } = useSidebarResize();
  // 窄窗口只是临时压窄，不改存档；压窄时不给拖（拖的起点是存档宽度，会跳）
  const narrow = useNarrowWindow();
  const width = narrow ? Math.min(savedWidth, NARROW_NAV_WIDTH) : savedWidth;
  const [closedGroups, toggleGroup] = useClosedGroups();
  const [creatingIssue, setCreatingIssue] = useState(false);
  // 更新公告状态在 MainLayout（Solo）里，Team 外壳是另一棵路由树，要在这里自己挂一份
  const {
    open: noticeOpen,
    mode: noticeMode,
    releaseNotes,
    allVersions: noticeAllVersions,
    loadVersion: noticeLoadVersion,
    dismiss: dismissNotice,
    onOpen: openNotice,
    onOpenVersion: openVersionNotice,
  } = useUpdateNotice();
  const openCreateIssue = useCallback(() => setCreatingIssue(true), []);
  useTeamShortcut('team-new-issue', openCreateIssue);
  useTeamGlobalShortcuts(spaceId);
  const newIssueKey = useAppShortcutDisplay('team-new-issue');
  const hasIssueDraft = useHasIssueDraft(spaceId);
  const isMac = window.electronAPI?.platform === 'darwin';
  // ChromeActions 钉在窗口左上角（mac 让红绿灯），切换器紧跟其后，与 Solo 侧栏顶行同一位置
  const chromeLeft = isMac ? CHROME_ACTIONS_GEOMETRY.macTrafficLightLeft : CHROME_ACTIONS_GEOMETRY.defaultLeft;
  const chromeRight = chromeLeft + CHROME_ACTIONS_GEOMETRY.teamClusterWidth;

  useRememberTeamRoute(dataOwnerId, spaceId);

  // 已不在这个团队空间（被移出 / 空间删除）就回 Solo；一个空间都不剩、又从没进过 Team 的进新建团队空间流程。取列表失败时不动。
  useEffect(() => {
    if (!spaces.loaded || spaces.spaces.some((s) => s.id === spaceId)) return;
    let alive = true;
    void loadTeamMe(user?.id ?? '', true).then(
      (me) => alive && navigate(needsOnboarding(me, spaces.spaces.length) ? ONBOARDING_PATH : '/cc-agent', { replace: true }),
    );
    return () => {
      alive = false;
    };
  }, [navigate, spaceId, spaces.loaded, spaces.spaces, user?.id]);

  // 正在看的对话（对话页 ?session=）不计入侧栏未读
  const foreground = useTeamWindowForeground();
  const viewingChat = foreground && pathname === teamPath(spaceId, 'chat') ? new URLSearchParams(search).get('session') : null;
  const chatUnread = useChatUnread(spaceId, viewingChat);
  const { t: tChat } = useTranslation('teamChat');
  const chatMenu = useContextMenu();
  const markingChatsRead = useRef(false);
  const markChatsRead = async () => {
    if (markingChatsRead.current) return;
    markingChatsRead.current = true;
    try {
      const receipt = await chatApi.readAll(spaceId);
      applyChatReadReceipt(teamQueryClient, spaceId, receipt.chat_ids, receipt.read_at);
    } catch {
      toast.error(tChat('readAllFailed'));
    } finally {
      markingChatsRead.current = false;
    }
  };
  // 右下角浮钮占着角落时，贴右下角的页面元素（预览面板、居中的批量操作条、吸底评论框）按这个距离让位
  const launcherShown = useFloatingChatVisible(pathname, teamPath(spaceId, 'chat'));
  const { ids: quickChats, remember: rememberQuickChat, forget: forgetQuickChat } = useQuickChatRecents('team:' + spaceId);
  const navRef = useRef<HTMLElement>(null);
  const navFade = useScrollFade(navRef, 24);
  const navRows = (items: NavItem[]) =>
    items.map((item) => (
      <NavRow
        key={item.page}
        to={teamPath(spaceId, item.page)}
        icon={item.icon}
        label={t(`nav.${item.label}`)}
        count={item.page === 'inbox' ? spaces.unread[spaceId] : item.page === 'chat' ? chatUnread : undefined}
        onContextMenu={item.page === 'chat' && chatUnread > 0 ? chatMenu.onContextMenu : undefined}
      />
    ));
  const currentIn = (items: NavItem[]) => {
    const item = items.find((i) => pathname.startsWith(teamPath(spaceId, i.page)));
    return item && t(`nav.${item.label}`);
  };
  const currentPin = pins.find((pin) =>
    (pin.item_type === 'issue' ? pathname : `${pathname}${search}`) === teamPath(spaceId, pinPath(pin)));

  return (
    <div className="flex h-screen flex-col">
    <div
      className="relative flex min-h-0 flex-1 bg-content-area text-foreground"
      style={{ '--team-nav-width': `${width}px` } as CSSProperties}
    >
      {chatMenu.menu(
        <DropdownMenuItem onSelect={() => void markChatsRead()}>
          <CheckCheck size={14} />{tChat('readAll')}
        </DropdownMenuItem>,
      )}
      {/* aside.bg-sidebar：和 Solo 侧栏吃同一套背景规则（CINDY 主题半透明、开壁纸时透明，见 globals.css）。
          只为套样式用 aside，不当地标；地标是里面带名字的「团队导航」 */}
      <aside
        role="none"
        aria-hidden={collapsed || undefined}
        className={cn(
          'relative shrink-0 overflow-hidden bg-sidebar',
          !isDragging && 'transition-[width] duration-[var(--motion-base)] ease-[var(--motion-ease-move)]',
          !collapsed && 'border-r border-sidebar-border',
        )}
        style={{ width: collapsed ? 0 : width }}
      >
        {/* 定宽内容层：收起时只被裁掉并淡出，不跟着宽度重排（同 Solo Sidebar） */}
        <div
          className={cn(
            'flex h-full flex-col transition-[opacity,visibility]',
            collapsed ? 'invisible opacity-0' : 'visible opacity-100',
          )}
          style={{ width }}
        >
          {/* 账号栏放在「团队导航」外面：它不是导航的一项 */}
          <aside aria-label={t('nav.ariaLabel')} className="flex min-h-0 flex-1 flex-col">
            {/* 标题栏行只留给窗口按钮（ChromeActions 浮在上面）；切换器是侧栏抬头，独占下面一行 */}
            <div className="h-[46px] shrink-0" style={WINDOW_DRAG_STYLE} />
            <div className="shrink-0 px-3 pb-2.5">
              <ModeSwitcher current={teamMode(spaceId)} state={spaces} />
            </div>

            {/* 顺序和行距跟 Solo 侧栏逐行对上：切换器下 14px →「新建」「搜索」，收件箱紧随其后，切模式时导航不跳 */}
            <div className="shrink-0 space-y-0.5 px-3 pb-0.5 pt-1">
              <button type="button" className={NAV_ROW_CLASS} onClick={openCreateIssue} aria-keyshortcuts={newIssueKey || undefined}>
                <span className="relative flex shrink-0">
                  <SquarePen size={15} strokeWidth={1.8} />
                  {/* 有没提交的草稿：图标右上角亮点（照 Multica DraftDot） */}
                  {hasIssueDraft && (
                    <span data-draft-dot aria-hidden className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-[var(--accent-cta-bg-pure)]" />
                  )}
                </span>
                <span className="min-w-0 flex-1 truncate text-left">{t('search.commands.newIssue')}</span>
                {newIssueKey && <SessionOrdinalBadgeKbd label={newIssueKey} />}
              </button>
              <TeamSearch
                key={spaceId}
                spaceId={spaceId}
                pages={[...TEAM_NAV.flatMap((g) => g.items), ...TEAM_NAV_FOOTER, SETTINGS_PAGE]}
                spaces={spaces.spaces}
                unread={spaces.unread}
              />
            </div>

            <nav ref={navRef} style={navFade} className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto pb-2 pl-3 [scrollbar-gutter:stable]">
              {TEAM_NAV.map(({ group, items }, index) => (
                <div key={group ?? 'personal'} className="flex flex-col gap-5">
                  {group ? (
                    <NavGroup
                      label={t(`nav.groups.${group}`)}
                      closed={closedGroups.has(group)}
                      onToggle={() => toggleGroup(group)}
                      current={currentIn(items)}
                    >
                      {navRows(items)}
                    </NavGroup>
                  ) : (
                    <div className="space-y-0.5">{navRows(items)}</div>
                  )}
                  {index === 0 && pins.length > 0 && (
                    <NavGroup
                      label={t('nav.groups.pinned')}
                      closed={closedGroups.has('pinned')}
                      onToggle={() => toggleGroup('pinned')}
                      current={currentPin && (currentPin.title || currentPin.item_id)}
                      count={pins.length}
                    >
                      <PinnedList spaceId={spaceId} pins={pins} onReorder={reorderPins} onUnpin={unpinPin} />
                    </NavGroup>
                  )}
                </div>
              ))}
            </nav>

            <div className="space-y-0.5 border-t border-sidebar-border px-3 pt-2">{navRows(TEAM_NAV_FOOTER)}</div>
          </aside>
          {/* 全局额度入口，与 Solo 侧栏同一个组件（Team 侧栏不走 Solo 的 Sidebar 外壳）。 */}
          {narrow && <SidebarQuotaEntry />}
          <UpdateBanner isCollapsed={false} onOpenVersionNotice={openVersionNotice} />
          <UserInfoSection isCollapsed={false} onOpenUpdateNotice={openNotice} />
        </div>
        {/* 拖边框改宽度，双击还原（同 Solo） */}
        {!collapsed && !narrow && (
          <div
            aria-hidden
            className="group/handle absolute right-0 top-0 z-10 h-full w-[4px] cursor-col-resize"
            onPointerDown={handleDragStart}
            onDoubleClick={resetWidth}
          >
            <div className="absolute right-0 top-0 h-full w-px bg-transparent transition-colors group-hover/handle:bg-sidebar-action-icon" />
          </div>
        )}
      </aside>

      {/* 底色和 Solo 主区同一个 bg-content-area：Cindy 主题窗口是透明的，没底色时 Windows 上整块发黑；开壁纸时它自动透明 */}
      <main
        className="relative flex min-w-0 flex-1 overflow-hidden bg-content-area"
        style={
          {
            '--team-chrome-inset': collapsed ? `${chromeRight + COMPACT_SWITCHER_WIDTH}px` : '0px',
            '--chat-launcher-clearance': narrow && launcherShown ? CHAT_LAUNCHER_CLEARANCE : '0px',
          } as CSSProperties
        }
      >
        {/* 换空间整页重挂：各页的本地 state 不带到另一个空间 */}
        <Outlet key={`${spaceId}:route`} />
        {/* 页内内容切换（收件箱详情等）时顶部亮 2px 进度条，见 components/motion.tsx */}
        <NavigationProgress />
        {/* 所有 Team 页面共用的右下角浮动对话；换空间重挂，对话记录按空间各一份 */}
        <FloatingChat key={`${spaceId}:floating-chat`} showFab={narrow} onChatChange={rememberQuickChat} />
      </main>

      {/* 排在页面之后：它的 no-drag 才能盖过页面标题行的拖拽区（见 windowDrag.tsx） */}
      <ChromeActions isSidebarCollapsed={collapsed} onToggleSidebar={toggleCollapsed} />
      {collapsed && (
        <div className="absolute top-0 z-20 flex h-[46px] items-center" style={{ ...WINDOW_NO_DRAG_STYLE, left: chromeRight + 4 }}>
          <ModeSwitcher compact current={teamMode(spaceId)} state={spaces} />
        </div>
      )}

      {!isMac && (
        <div className="absolute right-0 top-0 z-50 flex h-[46px] items-center pr-2" style={WINDOW_NO_DRAG_STYLE}>
          <WindowControls />
        </div>
      )}

      {creatingIssue && <NewIssueDialog spaceId={spaceId} onClose={() => setCreatingIssue(false)} />}
      {collapsed && <FloatingUpdateBanner enabled sharedInstallOnly onOpenVersionNotice={openVersionNotice} />}
      <InterruptedTasksResumeDialog suspended={Boolean(releaseNotes && noticeOpen)} />
      {releaseNotes && (
        <UpdateNoticeDialog
          open={noticeOpen}
          mode={noticeMode}
          releaseNotes={releaseNotes}
          allVersions={noticeAllVersions}
          loadVersion={noticeLoadVersion}
          onDismiss={dismissNotice}
        />
      )}
    </div>
    {!narrow && (
      <QuickChatBar leading={<SidebarQuotaEntry inFooter />}>
        {launcherShown && <TeamQuickChatActions spaceId={spaceId} visited={quickChats} onForget={forgetQuickChat} />}
      </QuickChatBar>
    )}
    </div>
  );
}
