/**
 * RightSidebarShell —— 右侧栏内容容器(TabBar + TabBody),挂在外壳 aside 之内。
 *
 * Phase 3 切换:渲染从 placeholder 改为 **plugin registry 驱动** ——
 *   - 每个 tab 通过 `getTabKind(kind).TabBody` 渲染对应 plugin 内容;
 *   - 多 tab 同时挂载,仅靠 CSS `hidden` 切换可见性(对齐 TabKindPlugin 接口注释
 *     "display:none 切换可见性,不卸载"),避免切顶层 tab 时 webview/编辑器 state
 *     丢失或重新挂载抖动;
 *   - plugin TabBody 收 `{ state, ctx }`,ctx 内 `patchState` 走 store.patchTabState
 *     乐观更新 + IPC 持久化;`workdir` 由 host(MainLayout)推上来。
 *
 * Phase 3 同步:Shell 顶层 import `./plugins`,触发各 plugin 的 import-side-effect
 * 注册(`registerTabKind`)。后续新 plugin 只需在 plugins/index.ts 加一行 import。
 *
 * Phase 2 简化保留:错误打日志、所有 IPC 失败本地回滚 + log;Phase 7 已收尾:添加失败按错误码 toast 统一暴露(见 handleAdd)。
 *
 * sessionId / workdir 由 host 透:
 *   - sessionId 为 null = 不在 cc-agent 路由,Shell 渲染空状态,store 不工作;
 *   - workdir 为空串 = remote session 或还没解析,plugin 自行降级渲染占位。
 */
// Modified by the Kwork project.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import { useAppShortcut } from '@/hooks/useAppShortcut';
import { RightSidebarDetach } from '@/components/layout/RightSidebarDetach';
import { RightSidebarMaximize } from '@/components/layout/RightSidebarMaximize';
import { CHROME_ACTIONS_GEOMETRY } from '@/components/layout/chromeActionsGeometry';
import {
  TabBar,
  TabStrip,
  TabTitleLabel,
  iconForTabKind,
  labelKeyForTabKind,
  type PopoutWindowOption,
} from './TabBar';
import { EmptyState } from './EmptyState';
import { getTabKind, hydrateTabState } from './registry';
import {
  addOrFocusSingletonTab,
  addTab,
  closeTab,
  ensureHydrated,
  getBucket,
  patchTabState,
  reorderTabs,
  setActiveTab,
  setTabCloseInterceptor,
  subscribe,
} from './store';
import type { TabKindHostContext, TabKindId, TabState } from './types';
// Side-effect import:触发各 plugin 模块顶层 registerTabKind(...)。Phase 3 注册
// file-browser;Phase 5 注册 web-browser。Shell 不直接消费 plugin 实例,只通过
// getTabKind 查 registry。
import './plugins';
import { initRsbBrowserBridge } from './lib/rsbBrowserBridge';
import { initPopupRouter, setPopupFallbackSession } from './lib/popupRouter';
import { TabBodyErrorBoundary } from './TabBodyErrorBoundary';
import { useRetainedBrowserTabHosts } from './hooks/useRetainedBrowserTabHosts';
import { WorkspaceTerminalPanel } from '@/features/workspace-terminal/WorkspaceTerminalPanel';
import { WorkspaceTerminalTabs } from '@/features/workspace-terminal/WorkspaceTerminalTabs';
import {
  activateTerminal,
  closeTerminalAndDispose,
  createTerminal,
  ensureTerminal,
  setTerminalHostWorkdir,
  useWorkspaceTerminalBucket,
} from '@/features/workspace-terminal/actions';
import { ChatSessionFileProvider, useChatSessionFileValue } from '@/components/chat/ChatSessionFileContext';
import { useTerminalDock } from '@/features/workspace-terminal/useTerminalDock';
import { Terminal as TerminalIcon } from 'lucide-react';
import { SidebarTabOverview, type TabOverviewItem } from './TabOverview';
import {
  summarizeSidebarTabWindows,
  useSidebarTabWindowsState,
} from '@/lib/sidebarTabWindowState';

const log = createLogger('rightSidebar.shell');
/** 页签独立窗口不承载工作区终端:终端归工作区,留在主窗侧栏 / 底部横条里。 */
const SOLO_HIDDEN_ADD_KINDS: ReadonlySet<TabKindId> = new Set<TabKindId>(['terminal']);

/**
 * 只重排可见页签:隐藏的(已弹出到独立窗口 / 不归本窗口承载的)页签当作原位不动的槽位。
 * orderedVisibleIds 与可见集合对不上时原样返回(放弃这次重排)。
 */
function mergeVisibleTabOrder(
  allTabs: readonly TabState[],
  orderedVisibleIds: readonly string[],
  hidden: ReadonlySet<string> | null,
): string[] {
  if (!hidden) return [...orderedVisibleIds];
  const visibleIds = allTabs.filter((tab) => !hidden.has(tab.id)).map((tab) => tab.id);
  const expected = new Set(visibleIds);
  if (
    orderedVisibleIds.length !== visibleIds.length ||
    new Set(orderedVisibleIds).size !== orderedVisibleIds.length ||
    orderedVisibleIds.some((id) => !expected.has(id))
  ) {
    return allTabs.map((tab) => tab.id);
  }
  let index = 0;
  return allTabs.map((tab) => (hidden.has(tab.id) ? tab.id : (orderedVisibleIds[index++] ?? tab.id)));
}
/**
 * Mac 合并顶栏右端 spacer 宽度,对应 MainLayout 浮层按钮簇(MainLayout.tsx
 * `isMac && rightSidebarAvailable` 那块 `absolute right-0 top-0 z-50` 浮层)
 * 展开态的占宽:3 个 h-7 w-7 按钮(detach / maximize / 折叠,28×3=84;
 * #650 起与左簇统一 28px 规格族)+ gap-1 × 2(4×2=8)+ pr-2(8)= 100。
 * 两处没有共享常量(浮层用 tailwind 类布局,绑不到同一个数字上),MainLayout
 * 侧增删按钮 / 改间距时必须同步核对本值,否则 tab strip 会被浮层遮挡或留白。
 */
const MAC_HEADER_ACTION_SPACER_PX = 100;
type RightTabDirection = 'prev' | 'next';

interface RightSidebarShellProps {
  /**
   * 当前 cc-agent session id;由 MainLayout 透传(CCAgentSessionView ownsRoute 时声明)。
   * null = 尚无激活会话(或不在 cc-agent 路由),store 不工作,Shell 渲染空状态。
   */
  sessionId: string | null;
  /**
   * 当前 cc-agent session 的 workingDir;空串 = remote session 或尚未解析,plugin 自行渲染占位。
   * file-browser plugin 据此驱动文件树 / 内容预览。
   */
  workdir: string;
  /** 非空 = SSH remote 会话(workdir 为远端路径);见 TabKindHostContext.remoteHostId。 */
  remoteHostId: string | null;
  /** device-link 会话归属：null = 已确认本机，undefined = 尚未解析。 */
  deviceLinkDeviceId?: string | null;
  /** RightSidebar aside 当前是否真实展开。折叠时 keep-alive body 仍挂载但不可见。 */
  shellVisible?: boolean;
  isMac: boolean;
  /**
   * 主窗口 Mac 内嵌形态专用:true 时 Shell 顶部渲染 46px 合并顶栏(#650 起随全局 chrome 行高 50→46)(TabStrip +
   * 右端浮层按钮让位 spacer),不再渲染 36px TabBar 行。detached 子窗口
   * (SidebarWindowLayout)**不传**此项 —— 子窗口有自己的 46px chrome,Shell
   * 维持旧 TabBar 行为(本期子窗口零改动)。
   */
  unifiedTopbar?: boolean;
  onCloseSidebar?: () => void;
  onMaximize?: () => void;
  /** maximize 态 — 用来让 TabBar 把 maximize 按钮换图标(Maximize2 ↔ Minimize2)。 */
  isMaximized?: boolean;
  /**
   * 主窗口左栏完全收起且当前面板 maximize 时，右栏 unified topbar 需要为
   * MainLayout 的浮动 ChromeActions 预留左侧 no-drag 占位；普通右栏/rail/独立
   * 子窗口不应消费这段空间。
   */
  reserveLeftChromeActions?: boolean;
  /** 工具面板处于最左 rail 邻位时，顶栏为浮动 ChromeActions 挖 no-drag 命中区并预留布局空间。 */
  railChromeActionsHitHole?: boolean;
  /** 「在新窗口中打开侧边栏」;仅 Win 端 TabBar 内渲染按钮(Mac 走 MainLayout 浮层)。 */
  onDetach?: () => void;
  /** TabBar 横带是否作为窗口拖拽区(见 TabBar 同名 prop):主窗口内嵌形态传
   *  false(空白处 = 拖面板手势面);detached 子窗口不传,默认 true。 */
  chromeWindowDrag?: boolean;
  /** M2(mac 交换态):面板当前贴哪条边。'left' 且非 maximize 时合并顶栏右端
   *  渲染真按钮(detach + maximize,面板自属控件跟面板走;折叠 toggle 恒在
   *  MainLayout 窗口右上浮层,不下沉进面板);'right'(默认)与 maximize 撑满态
   *  维持浮层 + 让位 spacer。仅 mac unifiedTopbar 形态消费。 */
  panelSide?: 'left' | 'right';
  /**
   * 本 session 的 tab 数从 >0 变为 0(用户关掉最后一个 tab)时回调一次。
   * host(MainLayout)据此自动收起右侧栏。只在「关闭动作」触发 —— 展开一个本就
   * 无 tab 的 session 不会触发(见下方 effect 的 prev>0 判据)。detached 子窗口不传。
   */
  onAllTabsClosed?: () => void;
  /**
   * 本宿主是否挂了底部的终端横条（`TerminalDockHost`）。
   *
   * 主窗口内嵌形态为 true；独立子窗口（SidebarWindowLayout）为 false —— 那里没有
   * 底部横条，用户的停靠偏好若停在 'bottom'，终端在这个窗口里就无处可挂。此时按
   * 右栏处理（而不是什么都不显示），并由本窗口的页签行给出切回入口。
   */
  hostsBottomDock?: boolean;
  /**
   * 页签右键菜单「在独立窗口中打开 / 移到窗口：…」:只把该页签弹出到自己的窗口,侧栏
   * 继续显示其余页签;带 targetWindowId = 搬进已有的弹出窗口。只有主窗口内嵌侧栏传
   * (整栏子窗口、页签独立窗口与会话副窗不传)。
   */
  onDetachTab?: (tabId: string, targetWindowId?: string) => void;
  /**
   * 页签独立窗口形态:Shell 只投影并挂载 main 指派给本窗口的这些页签,激活位只在
   * 本窗口内存里(不写任务桶),不向 main 上报「活跃侧栏会话」,不挂工作区终端。
   * 页签全部从桶里消失后 Shell 渲染为空,由 SidebarTabWindowLayout 关窗。
   */
  hostedTabIds?: ReadonlySet<string>;
  /** 页签独立窗口形态:右键菜单「合并回侧边栏」作用于被点的页签。 */
  onMergeBackTab?: (tabId: string) => void;
  /** 页签独立窗口形态:本窗口里经「+」新建的页签(乐观插入那一刻回调),宿主拿去收编。 */
  onTabCreated?: (tabId: string) => void;
  /** 当前激活页签变化(页签独立窗口的 ⌘W / 合并按钮要知道作用于谁)。 */
  onActiveTabChange?: (tabId: string | null) => void;
}

export function RightSidebarShell({
  sessionId,
  workdir,
  remoteHostId,
  deviceLinkDeviceId,
  shellVisible = true,
  isMac,
  unifiedTopbar = false,
  onCloseSidebar,
  onMaximize,
  isMaximized,
  onDetach,
  chromeWindowDrag = true,
  panelSide = 'right',
  onAllTabsClosed,
  reserveLeftChromeActions = false,
  railChromeActionsHitHole = false,
  hostsBottomDock = true,
  onDetachTab,
  hostedTabIds,
  onMergeBackTab,
  onTabCreated,
  onActiveTabChange,
}: RightSidebarShellProps) {
  const soloMode = hostedTabIds !== undefined;
  // 已弹出到独立窗口的页签:数据留在桶里,但本 Shell 不投影、不挂 body。
  // 页签独立窗口自身(soloMode)反过来只投影 main 指派给它承载的那几个。
  const poppedOutTabs = useSidebarTabWindowsState();
  const chromeActionsLeft = isMac
    ? CHROME_ACTIONS_GEOMETRY.macTrafficLightLeft
    : CHROME_ACTIONS_GEOMETRY.defaultLeft;
  // unifiedTopbar 本身有 px-2(8px) 左内边距。加上 chromeActionsLeft 后，
  // spacer 的布局起点正好落在 ChromeActions 簇之前，并在簇后保留 8px 呼吸间距。
  const leftChromeActionsSpacerWidth =
    unifiedTopbar && reserveLeftChromeActions
      ? chromeActionsLeft + CHROME_ACTIONS_GEOMETRY.clusterWidth
      : 0;
  // rail 邻位时浮动 ChromeActions 从工具面板左缘开始。命中洞保持 absolute
  // 对齐窗口坐标；另加正常流中的 spacer，把 TabStrip 推到按钮簇之后。
  const railChromeActionsSpacerWidth =
    unifiedTopbar && railChromeActionsHitHole
      ? CHROME_ACTIONS_GEOMETRY.clusterWidth
      : 0;
  const { t } = useTranslation();

  // RSB browser bridge (Phase 2):在 Shell 整个生命周期内只 init 一次。bridge 内部
  // 自带 idempotent guard,strict-mode 双 effect / 重复挂载都安全。bridge 绑定
  // pool.onRelease → main(LRU 淘汰 / 显式关 tab 同步清理 main 端 TabRegistry),
  // 以及 main → pool 的 automation pin 同步。teardown 不在这里调 —— bridge 是
  // 单例,Shell unmount(切 RSB / 切 session)不应解绑,否则 LRU 淘汰那条同步链
  // 就断了。Shell 真的退出场景在 app quit,进程整体下线无所谓。
  useEffect(() => {
    initRsbBrowserBridge();
  }, []);

  // 登记本宿主的工作目录 —— main 推来的 `open-terminal` 命令不带 workdir（只有各
  // renderer 的宿主自己知道），落地时按这里读到的算工作区。侧栏在"内嵌 ↔ 独立子
  // 窗口"之间迁移时两个 renderer 各登各的，命令也各自在本地消费。
  useEffect(() => {
    setTerminalHostWorkdir(workdir);
  }, [workdir]);

  // 订阅当前 sessionId 桶变化 —— useSyncExternalStore 在 sessionId 变化时,
  // 当次 render 就同步拿到新桶(cache miss 返回 EMPTY_BUCKET 单例,下面 hydrated
  // 判断渲染占位);避免老 useState+effect 模式下"切到新 session 第一帧仍看到
  // 旧 session tabs"的视觉跳变(规则 7)。
  //
  // getBucket cache miss 必须返回稳定 reference(EMPTY_BUCKET 单例),否则 React
  // 用 Object.is 比对 snapshot 时报警告 / 无限重渲染 —— 见 store.ts。
  const subscribeBucket = useCallback(
    (onChange: () => void) =>
      subscribe((changedSessionId) => {
        if (changedSessionId === sessionId) onChange();
      }),
    [sessionId],
  );
  const getBucketSnapshot = useCallback(() => getBucket(sessionId), [sessionId]);
  const bucket = useSyncExternalStore(subscribeBucket, getBucketSnapshot);

  useEffect(() => {
    // Phase 5: 推送当前焦点 RSB sessionId 给 main,让 RsbWebviewBackend 拿到。
    // null 也推(切到非 RSB 路由时),让 main 端清掉 active session — 否则
    // 之前的 sessionId 会成 stale 引用。setActiveSession 失败容错(preload 未就绪)。
    // 页签独立窗口不是侧栏宿主,不上报(主窗 / 整栏子窗口仍是「活跃侧栏会话」权威)。
    if (!soloMode) {
      void window.electronAPI?.rsbBrowserBridge
        ?.setActiveSession({ sessionId })
        .catch(() => undefined);
    }
    if (!sessionId) return;
    // 首次访问该 sessionId 时触发 IPC list 拉取;命中 cache 直接 noop。
    // 完成后 setBucket → notify → subscribeBucket 唤醒 useSyncExternalStore 重渲染。
    void ensureHydrated(sessionId).catch((err) => {
      log.error('ensureHydrated failed', { sessionId, err });
    });
  }, [sessionId, soloMode]);

  const hiddenTabIds = useMemo<ReadonlySet<string> | null>(() => {
    if (hostedTabIds) {
      return new Set(bucket.tabs.map((tab) => tab.id).filter((id) => !hostedTabIds.has(id)));
    }
    const ids = Object.keys(poppedOutTabs);
    return ids.length > 0 ? new Set(ids) : null;
  }, [bucket.tabs, hostedTabIds, poppedOutTabs]);
  const tabs = useMemo(
    () => (hiddenTabIds ? bucket.tabs.filter((tab) => !hiddenTabIds.has(tab.id)) : bucket.tabs),
    [bucket.tabs, hiddenTabIds],
  );
  // 页签独立窗口:激活位只在本窗口内存里(不写任务桶)。
  const [hostedActiveTabId, setHostedActiveTabId] = useState<string | null>(null);
  const activeTabId = soloMode
    ? hostedActiveTabId && tabs.some((tab) => tab.id === hostedActiveTabId)
      ? hostedActiveTabId
      : (tabs.at(-1)?.id ?? null)
    : tabs.some((tab) => tab.id === bucket.activeTabId)
      ? bucket.activeTabId
      : (tabs[0]?.id ?? null);

  useEffect(() => {
    onActiveTabChange?.(activeTabId);
  }, [activeTabId, onActiveTabChange]);

  // 页签独立窗口:本窗口里对任务激活位的写入(agent 的 focus tab-op、本窗口新建并激活)
  // 落在本地桶上,跟着切过去;只认激活位**变化**,不让桶的其它更新冲掉用户在窗口里的选择。
  const lastBucketActiveRef = useRef(bucket.activeTabId);
  useEffect(() => {
    if (lastBucketActiveRef.current === bucket.activeTabId) return;
    lastBucketActiveRef.current = bucket.activeTabId;
    if (!soloMode || !bucket.activeTabId || hiddenTabIds?.has(bucket.activeTabId)) return;
    setHostedActiveTabId(bucket.activeTabId);
  }, [bucket.activeTabId, hiddenTabIds, soloMode]);

  // 激活页签被弹出到独立窗口后,把任务的激活位落到侧栏里看得见的页签上:否则 ⌘W /
  // 切页签快捷键这些读任务激活位的路径会作用到已经不在侧栏里的那个页签。
  useEffect(() => {
    if (soloMode || !sessionId || !bucket.hydrated) return;
    if (!bucket.activeTabId || !hiddenTabIds?.has(bucket.activeTabId)) return;
    if (activeTabId === bucket.activeTabId) return;
    void setActiveTab(sessionId, activeTabId).catch((err) => {
      log.error('popped-out active-tab reconciliation failed', { sessionId, activeTabId, err });
    });
  }, [activeTabId, bucket.activeTabId, bucket.hydrated, hiddenTabIds, sessionId, soloMode]);

  const prevTabCountRef = useRef<number | null>(null);
  useEffect(() => {
    prevTabCountRef.current = null;
  }, [sessionId]);

  // 面板收束(2026-08):插件页签不再注册进右侧栏。历史会话里持久化的
  // `ghost:*` tab 是旧形态残留,发现即静默关闭 —— 这些 kind 已无渲染方,
  // 留着只会落到 PlaceholderBody 变成"敬请期待"的死页签。
  useEffect(() => {
    if (soloMode || !bucket.hydrated || !sessionId) return;
    const legacyGhostTabs = bucket.tabs.filter((tab) => tab.kind.startsWith('ghost:'));
    if (legacyGhostTabs.length === 0) return;
    void (async () => {
      for (const tab of legacyGhostTabs) {
        try {
          await closeTab(sessionId, tab.id);
        } catch (err) {
          log.error('legacy ghost tab prune failed', { sessionId, tabId: tab.id, err });
        }
      }
    })();
  }, [bucket.hydrated, bucket.tabs, sessionId, soloMode]);

  // 关掉最后一个 tab → 通知 host 自动收起侧栏。只在 tab 数「从 >0 变 0」的转变时
  // 触发,不是"等于 0"就触发:
  //   - hydrated 后首帧 prev===null 不触发(区分"刚加载出来就是空"与"关到空");
  //   - 展开一个本就 0-tab 的 session 也不会被立刻折叠,用户仍能在 EmptyState 加 tab。
  // sessionId 变化时重置计数,避免"切到一个空 session"被误判成"关空"。
  useEffect(() => {
    if (!bucket.hydrated) return; // 未 hydrate 的空数组不算"关空"
    const prev = prevTabCountRef.current;
    prevTabCountRef.current = tabs.length;
    if (prev !== null && prev > 0 && tabs.length === 0) {
      onAllTabsClosed?.();
    }
  }, [bucket.hydrated, tabs.length, onAllTabsClosed]);

  // ─── 工作区终端：页签进本条行，渲染体进内容区 ───
  //
  // 终端归工作区（不归会话），但它跟 RSB 页签共用同一条页签行 —— 这样「看终端」和
  // 「看 Subagent」是同一层级的动作，而不是「终端藏在某个页签里」。两者仍是两个
  // store、两种排序域，共享的只有外观与所在的那一行。
  //
  // 本宿主没有底部横条时（独立子窗口），停靠偏好若停在 bottom，按右栏处理 ——
  // 那个窗口里没有第二条可以挂的地方，什么都不显示会变成一个点不动的入口。
  const {
    dock: terminalDock,
    showing: terminalShowing,
    setDock: setTerminalDock,
    show: terminalShow,
    hide: terminalHide,
  } = useTerminalDock();
  const { workspaceKey: terminalWorkspaceKey, bucket: terminalBucket } =
    useWorkspaceTerminalBucket(workdir);
  // 页签独立窗口不挂工作区终端(终端归工作区,留在主窗侧栏 / 底部横条)。
  const effectiveTerminalDock = soloMode ? null : hostsBottomDock ? terminalDock : 'sidebar';
  /**
   * 内容区当前归终端（而不是归某个 RSB 页签）。
   *
   * 要求列表非空：关掉最后一条终端后自动把内容区还给 RSB。不然会停在"RSB 内容
   * 被藏起来、终端那边又什么都没有"的空面板上，用户只能靠再点一次别处才能出来。
   * 这也与底部的收尾一致（最后一条关掉后页签组整段消失，见 WorkspaceTerminalTabs）。
   */
  const terminalOwnsContent =
    effectiveTerminalDock === 'sidebar' &&
    terminalShowing &&
    terminalBucket.hydrated &&
    terminalBucket.tabs.length > 0;

  /**
   * 页签行要标成"当前"的那个 RSB 页签。
   *
   * 终端占着内容区时 RSB 侧没有任何页签是用户正看着的，所以传 null：不然点终端会有
   * 两个页签同时亮（文件浏览器那颗一直保持高亮）。store 里的 activeTabId 不动 —— 它
   * 记的是"切回 RSB 时该显示哪个"，切走再切回要恢复。页签总览（▾）一直是这个口径，
   * 这里跟上，两处一致。
   *
   * 只喂页签外观与"把 active 滚进视野"；快捷键切换 / 关闭读的是 store，不走这里。
   */
  const rowActiveTabId = terminalOwnsContent ? null : activeTabId;

  /**
   * 点终端页签：切到那一条，并把内容区让给终端。
   *
   * 与点 RSB 页签的区别在于「谁占内容区」是个两态开关，而不是一个 tab 列表里的
   * 选择 —— 终端不在 right_sidebar_tabs 里，没有 activeTabId 可占。所以这里改的是
   * `terminalShowing`；RSB 那边不需要清 active（终端显示时 RSB 内容整体隐藏，用户
   * 切回任一 RSB 页签即恢复）。
   */
  const handleTerminalActivate = useCallback(
    (tabId: string) => {
      if (!terminalWorkspaceKey) return;
      activateTerminal(terminalWorkspaceKey, tabId);
      terminalShow();
    },
    [terminalShow, terminalWorkspaceKey],
  );

  // 终端停靠在底部时不在这条行上画页签 —— 那一份在底部横条自己那条行里。两处
  // 同时画会让用户面对两份同名页签，且分不清点哪个才是"切过去"。
  // 不传 onAdd：本行的「+」是宿主的 AddTabDropdown，新建终端走它菜单里的「终端」
  // 一项（见 handleAdd），同一件事不开第二个按钮。
  // onDockChange 只在有第二个面可挂时传：独立子窗口没有底部横条（见
  // effectiveTerminalDock），菜单里留一条点完位置不变的项比没有更糟。
  const extraTerminalTabs =
    terminalWorkspaceKey && effectiveTerminalDock === 'sidebar' ? (
      <WorkspaceTerminalTabs
        bucket={terminalBucket}
        pillVariant={unifiedTopbar ? 'chip' : 'flush'}
        groupActive={terminalOwnsContent}
        onActivate={handleTerminalActivate}
        onClose={(tabId) => void closeTerminalAndDispose(terminalWorkspaceKey, tabId)}
        dock={effectiveTerminalDock}
        onDockChange={hostsBottomDock ? setTerminalDock : undefined}
        // 与 RSB 页签共用这一条弹性行（见 WorkspaceTerminalTabs.shareRow）：两类
        // 页签一起分摊宽度、一起收窄，窄到底才由外层横滑。
        shareRow
      />
    ) : null;

  /**
   * 显示终端，必要时补一条 —— 与「新建一条」相对的那半。
   *
   * 缺省状态(空面板里的「打开终端」)要的是"让我看到终端"：已经在跑的那条切过去就
   * 够了，再建一条等于把用户原来那条顶掉视线。快捷键 / 命令面板同语义，走
   * actions 的 openTerminalInHost。
   */
  const handleOpenTerminal = useCallback(() => {
    if (!terminalWorkspaceKey) {
      log.warn('handleOpenTerminal ignored: no terminal workspace', { workdir });
      return;
    }
    terminalShow();
    void ensureTerminal(terminalWorkspaceKey).catch((err) => {
      log.error('open terminal failed', { terminalWorkspaceKey, err });
    });
  }, [terminalShow, terminalWorkspaceKey, workdir]);

  const handleAdd = useCallback(
    (kind: TabKindId) => {
      if (!sessionId) {
        log.warn('handleAdd ignored: sessionId is null', { kind });
        return;
      }
      // 终端不是 RSB 页签：它归工作区、页签直接进本条页签行（见 extraTabs），所以
      // 这里不往 right_sidebar_tabs 写行。
      //
      // 「+」菜单是**添加**页签的入口，菜单里的「终端」因此是"再开一条"——与文件、
      // 浏览器那些项同一件事。做成"有就切过去"会让这条菜单在终端侧退化成只能开一
      // 条：工作区已有终端时点它没有任何变化。纯"打开终端"（看到已有的那条）由
      // handleOpenTerminal 与快捷键负责。
      if (kind === 'terminal') {
        if (soloMode) return;
        if (!terminalWorkspaceKey) {
          log.warn('handleAdd ignored: no terminal workspace', { workdir });
          return;
        }
        terminalShow();
        void createTerminal(terminalWorkspaceKey).catch((err) => {
          log.error('create terminal failed', { terminalWorkspaceKey, err });
        });
        return;
      }
      const plugin = getTabKind(kind);
      // Plugin 未注册的 kind(早期 Phase 还没接的 web-browser / terminal):
      // 仍允许建 tab,但 TabBody 会落到 PlaceholderBody。用户体感上点了「+」总有
      // 反馈,只是看到"敬请期待"而不是"无变化"。
      const initialState = plugin ? plugin.defaultState() : null;
      // 单例 kind(当前仅 review)走 addOrFocusSingletonTab:已存在则切到现有,
      // 否则正常 addTab。menu meta 的 singleton 字段是数据来源,目前只有 review。
      const isSingleton = plugin?.menu?.singleton === true;
      // 页签独立窗口:本窗口已承载该单例页签时直接切过去(窗口的激活位只在本地,走任务桶的
      // 聚焦路径不会更新它);新建的页签在乐观插入那一刻交给宿主收编(登记为本窗口承载)。
      if (soloMode && isSingleton) {
        const existing = tabs.find((tab) => tab.kind === kind);
        if (existing) {
          setHostedActiveTabId(existing.id);
          return;
        }
      }
      const addOpts = soloMode
        ? {
            onOptimisticAdd: (tabId: string) => {
              setHostedActiveTabId(tabId);
              onTabCreated?.(tabId);
            },
          }
        : undefined;
      const action = isSingleton
        ? addOrFocusSingletonTab(sessionId, kind, initialState, addOpts)
        : addTab(sessionId, kind, initialState, addOpts);
      void action.then((tab) => {
        if (kind === 'background-tasks' && (tab.state as { targetSessionId?: string } | null)?.targetSessionId) {
          return patchTabState(sessionId, tab.id, () => ({}));
        }
      }).catch((err) => {
        // 按错误码 toast:专属文案挂在全局 ipcError 命名空间(RIGHT_SIDEBAR_*),其余错误落通用 addFailed 兜底。
        toast.error(
          t(
            mapIpcErrorToI18nKey(err, {
              fallback: 'rightSidebar.tabs.addFailed',
            }),
          ),
        );
        log.error('handleAdd failed', { sessionId, kind, err });
      });
    },
    [onTabCreated, sessionId, soloMode, t, tabs, terminalShow, terminalWorkspaceKey, workdir],
  );

  const handleClose = useCallback(
    (tabId: string) => {
      if (!sessionId) return;
      void closeTab(sessionId, tabId).catch((err) => {
        log.error('handleClose failed', { sessionId, tabId, err });
      });
    },
    [sessionId],
  );

  const handleActivate = useCallback(
    (tabId: string) => {
      if (soloMode) {
        setHostedActiveTabId(tabId);
        return;
      }
      if (!sessionId) return;
      // 点 RSB 页签 = 内容区改归 RSB。不还回去的话，终端会一直压在 RSB 内容上面
      // （用户点了 Subagent，看到的还是终端）。
      terminalHide();
      void setActiveTab(sessionId, tabId).catch((err) => {
        log.error('handleActivate failed', { sessionId, tabId, err });
      });
    },
    [sessionId, soloMode, terminalHide],
  );

  const handleReorder = useCallback(
    (orderedIds: string[]) => {
      if (!sessionId) return;
      // 只重排本 Shell 看得见的页签:已弹出 / 不归本窗口承载的页签原位保留。
      const fullOrder = mergeVisibleTabOrder(bucket.tabs, orderedIds, hiddenTabIds);
      void reorderTabs(sessionId, fullOrder).catch((err) => {
        log.error('handleReorder failed', { sessionId, orderedIds, err });
      });
    },
    [bucket.tabs, hiddenTabIds, sessionId],
  );

  // 主窗:同任务已弹出的页签窗口,右键菜单「移到窗口：…」的目标。标签用窗口里第一个
  // 页签的标题(插件的 TabPillTitle 组件,不是字符串)。
  const popoutWindows = useMemo<PopoutWindowOption[] | undefined>(() => {
    if (soloMode || !onDetachTab) return undefined;
    const options: PopoutWindowOption[] = [];
    for (const summary of summarizeSidebarTabWindows(poppedOutTabs)) {
      if (summary.sessionId !== sessionId) continue;
      const firstTab = bucket.tabs.find((tab) => summary.tabIds.includes(tab.id));
      if (!firstTab) continue;
      options.push({
        windowId: summary.windowId,
        label: <TabTitleLabel tab={firstTab} sessionId={sessionId} />,
      });
    }
    return options.length > 0 ? options : undefined;
  }, [bucket.tabs, onDetachTab, poppedOutTabs, sessionId, soloMode]);
  const detachTab = soloMode ? undefined : onDetachTab;
  const hiddenAddKinds = soloMode ? SOLO_HIDDEN_ADD_KINDS : undefined;
  /**
   * 页签总览的条目 —— **RSB 页签 + 终端页签**，顺序与行上一致（先 RSB 后终端）。
   *
   * 两类的激活/关闭语义不同（RSB 走 sessionId 桶、终端走工作区桶），所以在这里
   * 各自包成回调，浮层本身不认 kind。只有 RSB 页签有 kind 图标；终端统一用终端图标。
   */
  const overviewItems = useMemo<TabOverviewItem[]>(() => {
    const rsb: TabOverviewItem[] = tabs.map((tab) => {
      const plugin = getTabKind(tab.kind);
      const Icon = plugin?.menu?.icon ?? iconForTabKind(tab.kind);
      const label = t(labelKeyForTabKind(tab.kind));
      // 名字要与行上那条页签**长得一样**：各 plugin 的 TabPillTitle 现算（文件页签
      // 显示打开的那个文件名），所以这里渲染同一个组件，而不是自己拼一个 kind 名。
      const TitleNode = plugin?.TabPillTitle;
      const hydrated = hydrateTabState(plugin, tab.state);
      return {
        id: `rsb:${tab.id}`,
        icon: <Icon size={13} />,
        title: TitleNode ? (
          <TitleNode state={hydrated} sessionId={sessionId} active={false} t={t} />
        ) : (
          label
        ),
        // 搜索只能按 kind 名匹配 —— plugin 现算的副标题（文件名等）在渲染前拿不到
        // 纯文本。这是这一版的已知取舍，不是遗漏。
        searchText: label,
        active: !terminalOwnsContent && tab.id === activeTabId,
        // RSB 的持久化行里没有打开时刻 —— 不为了填满这一列而编一个时间。
        openedAt: null,
        onActivate: () => handleActivate(tab.id),
        onClose: () => handleClose(tab.id),
      };
    });
    const term: TabOverviewItem[] =
      effectiveTerminalDock === 'sidebar' && terminalBucket.hydrated
        ? terminalBucket.tabs.map((tab, index) => {
            const title = t('rightSidebar.terminal.tabOrdinal', { n: index + 1 });
            return {
              id: `term:${tab.id}`,
              icon: <TerminalIcon size={13} />,
              title,
              searchText: title,
              active:
                terminalOwnsContent &&
                tab.id === (terminalBucket.activeTabId ?? terminalBucket.tabs[0]?.id ?? null),
              openedAt: tab.createdAt,
              onActivate: () => handleTerminalActivate(tab.id),
              onClose: () => {
                if (terminalWorkspaceKey) {
                  void closeTerminalAndDispose(terminalWorkspaceKey, tab.id);
                }
              },
            };
          })
        : [];
    return [...rsb, ...term];
  }, [
    activeTabId,
    effectiveTerminalDock,
    handleActivate,
    handleClose,
    handleTerminalActivate,
    sessionId,
    t,
    tabs,
    terminalBucket,
    terminalOwnsContent,
    terminalWorkspaceKey,
  ]);

  // 有页签时总览才有意义 —— 空行不该多出一个点开是空的按钮。
  const overview = overviewItems.length > 0 ? <SidebarTabOverview items={overviewItems} /> : null;

  const handleCycleTab = useCallback(
    (direction: RightTabDirection): boolean => {
      if (!sessionId) return false;
      // 右侧栏存在但折叠 / 单 tab 时按键语义是 no-op,仍需消费以免漏给系统菜单。
      if (!shellVisible || tabs.length < 2) return true;
      const activeIndex = tabs.findIndex((tab) => tab.id === activeTabId);
      const nextIndex =
        activeIndex < 0
          ? direction === 'next'
            ? 0
            : tabs.length - 1
          : (activeIndex + (direction === 'next' ? 1 : -1) + tabs.length) % tabs.length;
      const nextTabId = tabs[nextIndex]?.id;
      if (!nextTabId || nextTabId === activeTabId) return false;
      if (soloMode) {
        setHostedActiveTabId(nextTabId);
        return true;
      }
      void setActiveTab(sessionId, nextTabId).catch((err) => {
        log.error('cycle right sidebar tab failed', { sessionId, direction, nextTabId, err });
      });
      return true;
    },
    [activeTabId, sessionId, shellVisible, soloMode, tabs],
  );

  useAppShortcut('right-tab-prev', () => handleCycleTab('prev'), {
    enabled: Boolean(sessionId),
    stopImmediate: true,
  });
  useAppShortcut('right-tab-next', () => handleCycleTab('next'), {
    enabled: Boolean(sessionId),
    stopImmediate: true,
  });

  // 右键菜单"关闭其他":关掉除 keep 外的所有 tab。
  // 用现有 closeTab 串行 await(避免一次 close 多个时位置 reorder 竞态);
  // store 单 IPC 调用很轻,N=5 也只是几十 ms,Phase 7 如果要优化再加 batch close API。
  const handleCloseOthers = useCallback(
    async (keepTabId: string) => {
      if (!sessionId) return;
      const targets = tabs.filter((t) => t.id !== keepTabId).map((t) => t.id);
      for (const tabId of targets) {
        try {
          await closeTab(sessionId, tabId);
        } catch (err) {
          log.error('handleCloseOthers: closeTab failed', { sessionId, tabId, err });
          break; // 串行下一个失败时停止,避免连环错误
        }
      }
    },
    [sessionId, tabs],
  );

  // 右键菜单"关闭所有":关掉本 session 的全部 tab。
  const handleCloseAll = useCallback(async () => {
    if (!sessionId) return;
    const targets = tabs.map((t) => t.id);
    for (const tabId of targets) {
      try {
        await closeTab(sessionId, tabId);
      } catch (err) {
        log.error('handleCloseAll: closeTab failed', { sessionId, tabId, err });
        break;
      }
    }
  }, [sessionId, tabs]);

  // popup 路由已挪到窗口级常驻模块(lib/popupRouter.ts):订阅不随 Shell 生命
  // 周期,用户离开聊天视图 / main 端归属等待期间 route 切换都不再丢 popup。
  // Shell 只负责两件事:确保 router 已 init(幂等,与 bridge 同款),以及把
  // "用户正在看的 session"喂给 router 作无归属 popup 的回落目标(保留最后
  // 已知值,Shell 卸载期间到达的 popup 仍有处可去)。
  useEffect(() => {
    initPopupRouter();
  }, []);
  useEffect(() => {
    setPopupFallbackSession(sessionId);
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    const off = window.electronAPI.onRsbBrowserCommand(({ command }) => {
      if (command === 'right-tab-prev') {
        handleCycleTab('prev');
      } else if (command === 'right-tab-next') {
        handleCycleTab('next');
      }
    });
    return off;
  }, [handleCycleTab, sessionId]);

  const bodyHosts = useRetainedBrowserTabHosts(
    bucket.hydrated
      ? tabs.map((tab) => ({ tab, sessionId, workdir, remoteHostId, deviceLinkDeviceId }))
      : [],
  );

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      {unifiedTopbar ? (
        <div
          data-testid="right-sidebar-unified-topbar"
          // bg 走 --panel-bg 与下方 TabBar / Body 同源(2026-07-21 用户裁决:CINDY 下
          // globals.css 会把 .bg-[var(--panel-bg)] 统一映射到玻璃底,原 bg-content-area
          // 是不透明灰,导致顶栏与面板体两种底色打架;其他 family 两 token 同为 surface,零变化)。
          className="relative flex h-[46px] shrink-0 flex-none items-center border-b border-[var(--border-default)] bg-[var(--panel-bg)] px-2"
          style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
        >
          {railChromeActionsHitHole && (
            <div
              aria-hidden
              data-testid="right-sidebar-rail-chrome-actions-hit-hole"
              className="absolute left-0 top-0 h-full"
              style={
                {
                  width: CHROME_ACTIONS_GEOMETRY.clusterWidth,
                  WebkitAppRegion: 'no-drag',
                } as React.CSSProperties
              }
            />
          )}
          {railChromeActionsSpacerWidth > 0 && (
            <div
              aria-hidden
              data-testid="right-sidebar-rail-chrome-actions-spacer"
              className="h-full shrink-0"
              style={
                {
                  width: railChromeActionsSpacerWidth,
                  WebkitAppRegion: 'no-drag',
                } as React.CSSProperties
              }
            />
          )}
          {leftChromeActionsSpacerWidth > 0 && (
            <div
              aria-hidden
              data-testid="right-sidebar-left-chrome-actions-spacer"
              className="h-full shrink-0"
              style={
                {
                  width: leftChromeActionsSpacerWidth,
                  WebkitAppRegion: 'no-drag',
                } as React.CSSProperties
              }
            />
          )}
          {/* pillVariant="chip":pills 垂直居中的浮动 chip(完整圆角 + 四边框),
              与「+」、右侧浮层按钮共享宿主栏水平中线(对齐 Codex)——贴底 flush
              样式在 46px 高栏里会与居中控件错位。
              「+」wrapper 传 h-[30px](pill 高)而非 h-full:TabStrip 根高度由
              内容驱动,百分比高度会退化。 */}
          <TabStrip
            tabs={tabs}
            activeTabId={rowActiveTabId}
            sessionId={sessionId}
            onActivate={handleActivate}
            onClose={handleClose}
            onReorder={handleReorder}
            onAdd={handleAdd}
            onCloseOthers={handleCloseOthers}
            onCloseAll={handleCloseAll}
            onDetachTab={detachTab}
            popoutWindows={popoutWindows}
            onMergeBackTab={onMergeBackTab}
            hiddenAddKinds={hiddenAddKinds}
            pillVariant="chip"
            addButtonWrapperClassName="h-[30px]"
            extraTabs={extraTerminalTabs}
        overview={overview}
          />
          {/* 右端两态(M2,2026-07-09 Lizi 口径修订):
              - 贴右(默认)/ maximize 撑满:MainLayout 的 mac 浮层按钮钉在窗口
                右上角(此时正压在本顶栏右端),这里用固定 spacer 给 detach /
                maximize / 折叠三按钮让位,避免 tab strip 展开时压到浮层下方。
              - 贴左(非 maximize):窗口右上浮层只剩折叠 toggle(钉在最右 pane
                = 聊天区的顶栏角上,不跟面板跑),面板自属控件跟面板走 —— 在本
                顶栏右端渲染真按钮(detach + maximize)。 */}
          {panelSide === 'left' && !isMaximized ? (
            <div
              data-testid="right-sidebar-topbar-actions"
              className="flex h-full shrink-0 items-center gap-1"
              style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
            >
              {onDetach && <RightSidebarDetach size="toolbar" onDetach={onDetach} />}
              {onMaximize && (
                <RightSidebarMaximize
                  size="toolbar"
                  onMaximize={onMaximize}
                  isMaximized={isMaximized}
                />
              )}
            </div>
          ) : (
            <div
              aria-hidden
              className="pointer-events-none h-full shrink-0"
              style={{ width: MAC_HEADER_ACTION_SPACER_PX }}
            />
          )}
        </div>
      ) : (
        <TabBar
          tabs={tabs}
          activeTabId={rowActiveTabId}
          sessionId={sessionId}
          onActivate={handleActivate}
          onClose={handleClose}
          onReorder={handleReorder}
          onAdd={handleAdd}
          showWindowControls={!isMac}
          onMaximize={onMaximize}
          onCloseSidebar={onCloseSidebar}
          isMaximized={isMaximized}
          onDetach={onDetach}
          onCloseOthers={handleCloseOthers}
          onCloseAll={handleCloseAll}
          onDetachTab={detachTab}
          popoutWindows={popoutWindows}
          onMergeBackTab={onMergeBackTab}
          hiddenAddKinds={hiddenAddKinds}
          chromeWindowDrag={chromeWindowDrag}
          extraTabs={extraTerminalTabs}
        overview={overview}
        />
      )}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--panel-bg)]">
        {/* RSB 内容 —— 终端占用内容区时整体隐藏，但**保持挂载**：与规则 7 同理，
            webview / 编辑器 / 文件树 expansion 不能因为看了眼终端就被重建。
            隐藏走 OFFSTAGE 而不是 display:none：内置浏览器要保留真实尺寸供 agent 截图。 */}
        <div
          className={`flex min-h-0 flex-col overflow-hidden ${terminalOwnsContent ? OFFSTAGE_CLASS : 'flex-1'}`}
        >
          {/* 首次切到某 session 时 cache 尚未 hydrate(等 IPC list 回包),保留 panel
              背景而非闪 EmptyState —— EmptyState 是"真的没 tab"的 Welcome 内容。
              sessionId 为 null 也走这条:Shell 不显示任何内容(无激活会话)。 */}
          {!bucket.hydrated || soloMode ? null : tabs.length === 0 ? (
            // tab 列表为空时永远渲染 EmptyState。审查页签只通过「+」dropdown 或
            // EmptyState 的"打开审查"入口由用户主动创建。
            <EmptyState
              onAddFileTab={() => handleAdd('file-browser')}
              onAddSideChatTab={() => handleAdd('side-chat')}
              onAddReviewTab={() => handleAdd('review')}
              onAddSubagentsTab={() => handleAdd('subagents')}
              onAddBackgroundTasksTab={() => handleAdd('background-tasks')}
              onAddBrowserTab={() => handleAdd('web-browser')}
              onAddTerminalTab={handleOpenTerminal}
            />
          ) : null}
          {/* 所有 tab 都挂载,只切换可见性(规则 7:杜绝切顶层 tab 时 plugin 内部 state /
              webview / 编辑器 / 文件树 expansion 全部丢失重建)。pointer-events 用
              `hidden` 自然 disable,visibility 状态由 onVisibilityChange 给 plugin。
              前台任务为空或还在 hydrate 时也保持同一个 keyed 列表:已建 guest 的后台
              浏览器保留原 slot 和所属任务上下文,何时释放仍由 webview 池决定。 */}
          {bodyHosts.map((host) => (
            <PluginBodyHost
              key={host.tab.id}
              {...host}
              active={host.sessionId === sessionId && host.tab.id === activeTabId}
              shellVisible={shellVisible}
              t={t}
            />
          ))}
        </div>
        {/* 终端渲染体（停靠在右栏时挂这里；停靠在底部时由 TerminalDockHost 挂，两处
            不会同时存在 —— 一个 xterm 实例只能有一个 DOM 宿主）。同样常挂、切可见性，
            切回 RSB 页签不该丢掉终端已经滚过的内容。 */}
        {effectiveTerminalDock === 'sidebar' && (
          <div
            className={
              terminalOwnsContent ? 'flex min-h-0 flex-1 flex-col overflow-hidden' : 'hidden'
            }
          >
            <WorkspaceTerminalPanel
              workdir={workdir}
              remoteHostId={remoteHostId}
              active={terminalOwnsContent}
              shellVisible={shellVisible}
            />
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * 不可见但保留布局尺寸：叠在内容区原位、透明、不拦鼠标，宽高与内容区相同。
 * 不能挪到内容区外被 overflow-hidden 裁掉：整块在视口外的 webview guest 不出帧，agent 截图
 * （capturePage）永不返回。visibility:hidden 让里面的控件不可见、不可聚焦；webview 的池 wrapper
 * 自己设 visibility:visible（见 browserWebviewPool），guest 不会因此被当成隐藏帧。
 */
const OFFSTAGE_CLASS = 'pointer-events-none invisible absolute inset-0 opacity-0';

interface PluginBodyHostProps {
  tab: TabState;
  active: boolean;
  sessionId: string | null;
  workdir: string;
  remoteHostId: string | null;
  deviceLinkDeviceId?: string | null;
  shellVisible: boolean;
  t: ReturnType<typeof useTranslation>['t'];
}

/**
 * 单个 tab 的 body 挂载点 —— 解析 plugin、构造 ctx、按 active 切换可见性。
 *
 * 一个 PluginBodyHost 实例的生命周期 = 一个 tab 的生命周期(Shell 不卸载内部 plugin
 * 子树),内部 state(如 file tree expansion / webview content)切顶层 tab 不丢。
 *
 * sessionId 为 null 时 host 也已经在上层 short-circuit 到 EmptyState,不会跑到这里;
 * 但类型上 ctx.sessionId 是 string,需断言。
 */
function PluginBodyHost({
  tab,
  active,
  sessionId,
  workdir,
  remoteHostId,
  deviceLinkDeviceId,
  shellVisible,
  t,
}: PluginBodyHostProps) {
  const plugin = getTabKind(tab.kind);

  // 构造 plugin host ctx。patchState 通过 store.patchTabState 走 store + IPC,
  // 失败回滚。useCallback dep 锁 sessionId + tab.id,plugin 内部 useEffect 监听 ctx
  // identity 才不会无意义重跑。
  //
  // onVisibilityChange v1 仅作占位钩子(plugin 自检 active 与否的辅助通道,Phase 4
  // webview 加 mute 时再消费)。
  const ctx = useMemo<TabKindHostContext>(
    () => ({
      tabId: tab.id,
      sessionId: sessionId ?? '',
      workdir,
      remoteHostId,
      deviceLinkDeviceId,
      patchState: (patch: unknown) => {
        if (!sessionId) return;
        void patchTabState(sessionId, tab.id, (current) => {
          // 默认对象浅合并语义。plugin 想完全替换可传 fn-style;但这里 ctx 接口固定
          // 是 patch object,plugin 调用方负责传可序列化的部分 state diff。
          if (
            current &&
            typeof current === 'object' &&
            patch &&
            typeof patch === 'object' &&
            !Array.isArray(current) &&
            !Array.isArray(patch)
          ) {
            return { ...current, ...patch };
          }
          return patch;
        }).catch((err) => {
          log.error('patchState failed', { sessionId, tabId: tab.id, err });
        });
      },
      onVisibilityChange: () => {
        // Phase 4/5 真消费(webview mute / 暂停媒体);v1 noop。
      },
      setCloseInterceptor: (interceptor) => setTabCloseInterceptor(tab.id, interceptor),
    }),
    [sessionId, workdir, remoteHostId, deviceLinkDeviceId, tab.id],
  );

  // active 切换:走 effect 通知 plugin(plugin 自己内部用 ctx.onVisibilityChange
  // 时机控制媒体 / 焦点)。
  useEffect(() => {
    ctx.onVisibilityChange(active && shellVisible);
  }, [active, ctx, shellVisible]);

  // 规范化 raw state → plugin state:Phase 2 创的旧 tab 持久化是 null,plugin
  // 直接 `state.xxx` 会 NPE。走 hydrateTabState helper(优先 plugin.hydrateState,
  // 否则 null → defaultState 兜底)。TabBar 渲染 TabPill 时也走同一 helper,保证
  // body / pill 两边看到的 state 形状一致。
  const hydratedState = useMemo(() => hydrateTabState(plugin, tab.state), [plugin, tab.state]);
  // 右栏面板(子 agent 对话、审查里的 md 预览等)复用聊天组件渲染会话文件,和聊天流
  // 一样要知道文件在哪台机器上,远程会话的图片才会去 Server / 远端取。
  const sessionFileValue = useChatSessionFileValue(sessionId ?? undefined, workdir, remoteHostId);

  // 内置浏览器页签不在前台时不用 display:none：那会把 webview 缩成 0×0，agent 截图拿到空图、
  // 点击落空。挪到可视区外保留面板尺寸，guest 照常渲染；其它页签仍按 display:none 隐藏。
  const hiddenClass = tab.kind === 'web-browser' ? OFFSTAGE_CLASS : 'hidden';
  return (
    <div
      className={active ? 'flex min-h-0 flex-1 flex-col overflow-hidden' : hiddenClass}
      aria-hidden={!active || undefined}
    >
      {plugin ? (
        <TabBodyErrorBoundary tabId={tab.id} tabKind={tab.kind} t={t}>
          <ChatSessionFileProvider value={sessionFileValue}>
            <plugin.TabBody
              state={hydratedState}
              ctx={ctx}
              active={active}
              shellVisible={shellVisible}
            />
          </ChatSessionFileProvider>
        </TabBodyErrorBoundary>
      ) : (
        <PlaceholderBody tab={tab} t={t} />
      )}
    </div>
  );
}

/** Plugin 未注册的兜底。 */
function PlaceholderBody({ tab, t }: { tab: TabState; t: ReturnType<typeof useTranslation>['t'] }) {
  return (
    <div className="flex flex-1 items-center justify-center text-12 text-[var(--text-tertiary)]">
      <span>{t('rightSidebar.tabs.placeholderHint', { kind: tab.kind })}</span>
    </div>
  );
}
