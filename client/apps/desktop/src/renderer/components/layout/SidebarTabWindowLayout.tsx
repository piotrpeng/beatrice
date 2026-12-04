/**
 * SidebarTabWindowLayout —— 右侧栏页签独立窗口的根组件(一扇窗 = 住在别的窗口里的页签组)。
 *
 * 窗口由 main/sidebar-tab-window/window.ts 打开(`?sidebarWindow=1&sidebarTabWindow=1`,
 * 与整栏子窗口同一入口、同一主 preload),router 在 `/sidebar-window` 下按 isSidebarTabWindow
 * 分流进来。本组件:
 *   - 等 main 指派(预热的 spare 窗口在壳挂载后才收到指派;重载时主动 getAssignment
 *     拿回;页签加入 / 离开时 main 重发全量):登记本窗口承载的页签、导入不可持久化
 *     会话的内存快照,再把会话交给 RightSidebarShell(hostedTabIds 形态:只投影 / 挂载
 *     这些页签,页签条与「+」照常,激活位只在本窗口内存里)。
 *   - 双阶段就绪握手:mount → rendererReady;至少一个被指派页签在场 → presentationReady,
 *     main 这时才 show。
 *   - 46px 自绘 chrome(与整栏子窗口同款):mac 左端红绿灯让位,右端「合并回侧边栏」
 *     (当前页签)+ win 端 WindowControls(关窗 = 关闭窗口里的全部页签)。
 *   - 「合并回侧边栏」(按钮 / 右键菜单):按页签交回(不可持久化会话附内存态);窗口
 *     清空后 main 关窗。
 *   - 关窗 = 关闭全部页签(红绿灯 / Windows X / 原生关窗请求);⌘W = 关闭当前页签。
 *     都走 store.closeTab,与侧边栏里关页签同一流程(插件 onBeforeClose、确认拦截照常,
 *     被否决则留着)。页签从桶里消失后通知 main 从本窗口摘掉(不交回),最后一个离开即关窗。
 *   - 「+」新建的页签乐观登记为本窗口承载并请 main 收编,主窗不会把它画出来。
 *   - 显隐推送:隐藏时模糊焦点。
 *
 * 与 SidebarWindowLayout 一样挂 useDeviceLinkRemoteProjects:device-link 远程会话镜像是
 * 每个 renderer 一份,store 靠它识别不可持久化会话。
 */
// Modified by the Kwork project.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { PanelRight } from 'lucide-react';

import { RightSidebarShell } from '@/features/right-sidebar/RightSidebarShell';
import { TabTitleLabel } from '@/features/right-sidebar/TabBar';
import { useDeviceLinkRemoteProjects } from '@/features/device-link/useDeviceLinkRemoteProjects';
import { browserWebviewPool } from '@/features/right-sidebar/lib/browserWebviewPool';
import {
  addHostedTabId,
  setHostedTabIds,
  useHostedTabIds,
} from '@/features/right-sidebar/lib/tabHosting';
import {
  closeTab,
  getBucket,
  getSingleTabSnapshot,
  importTabSnapshot,
  isTabClosing,
  refreshSessionFromDb,
  subscribe,
} from '@/features/right-sidebar/store';
import { WindowControls } from '@/components/title-bar/WindowControls';
import { useAppShortcut } from '@/hooks/useAppShortcut';
import { useCloseShortcutShellOwner } from '@/hooks/useCloseWindowShortcut';
import { createLogger } from '@/lib/logger';
import type {
  SidebarTabWindowAssignmentPayload,
  SidebarTabWindowTabRef,
} from '../../../shared/sidebarTabWindow';

const log = createLogger('SidebarTabWindowLayout');

/** 新搬入页签在本窗口出现前的宽限:数据库刷新回来 / 主窗创建写入落定所需的时间。 */
const NEW_TAB_GRACE_MS = 5000;

export function SidebarTabWindowLayout() {
  const { t } = useTranslation();
  useDeviceLinkRemoteProjects();
  const isMac = window.electronAPI?.platform === 'darwin';
  const api = window.electronAPI?.sidebarTabWindow;
  const [assignment, setAssignment] = useState<SidebarTabWindowAssignmentPayload | null>(null);
  const [windowVisible, setWindowVisible] = useState(false);
  const presentationReadySentRef = useRef(false);
  /** 已向 main 报过「在本窗口里消失了」的页签,避免重复 close-for-tab。 */
  const reportedGoneRef = useRef(new Set<string>());
  /** 本窗口见到过「在场」的页签:没见过的新搬入页签有一段宽限,不立刻当作已消失。 */
  const seenRef = useRef(new Set<string>());
  /** 页签被指派给本窗口的时间(宽限起点)。 */
  const assignedAtRef = useRef(new Map<string, number>());
  const lastAssignedIdsRef = useRef<ReadonlySet<string> | null>(null);
  const [recheck, setRecheck] = useState(0);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);

  const applyAssignment = useCallback((next: SidebarTabWindowAssignmentPayload) => {
    const previousIds = lastAssignedIdsRef.current;
    const nextIds = new Set(next.tabs.map((tab) => tab.tabId));
    const addedIds = new Set([...nextIds].filter((id) => !previousIds?.has(id)));
    lastAssignedIdsRef.current = nextIds;
    // 必须早于 Shell 的 ensureHydrated:不可持久化会话只能从这份快照水合。首次指派整桶导入;
    // 后续指派(搬入新页签)只并入新增页签的数据,不抹掉窗口里已有页签刚改的状态。
    if (next.handoff) {
      importTabSnapshot(next.handoff, previousIds === null ? {} : { onlyTabIds: addedIds });
    }
    setHostedTabIds(next.tabs.map((tab) => tab.tabId));
    const now = Date.now();
    for (const id of addedIds) assignedAtRef.current.set(id, now);
    // 搬入的页签在主窗刚改过的数据可能还没通过数据库广播传到本窗口缓存:按数据库强制取一次
    // 最新,并让「已消失」判定等它回来(见下方宽限)。
    if (previousIds !== null) {
      const bySession = new Map<string, string[]>();
      for (const ref of next.tabs) {
        if (!addedIds.has(ref.tabId) || ref.sessionId === null) continue;
        bySession.set(ref.sessionId, [...(bySession.get(ref.sessionId) ?? []), ref.tabId]);
      }
      for (const [sid, ids] of bySession) {
        void refreshSessionFromDb(sid, { forceTabIds: ids }).catch((err) =>
          log.warn('refresh moved-in tabs failed', { sessionId: sid, err }),
        );
      }
    }
    for (const id of [...reportedGoneRef.current]) {
      if (!nextIds.has(id)) reportedGoneRef.current.delete(id);
    }
    for (const id of [...seenRef.current]) if (!nextIds.has(id)) seenRef.current.delete(id);
    setAssignment(next);
  }, []);

  // mount:订阅指派推送 + 主动拉一次(重载 / 推送早于订阅)+ renderer-ready 握手。
  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    const offAssigned = api.onAssigned((next) => {
      if (!cancelled) applyAssignment(next);
    });
    void api
      .getAssignment()
      .then((next) => {
        if (!cancelled && next) applyAssignment(next);
      })
      .catch((err) => log.warn('getAssignment failed', err));
    void api.rendererReady().catch((err) => {
      log.warn('renderer-ready handshake failed', err);
    });
    return () => {
      cancelled = true;
      offAssigned();
    };
  }, [api, applyAssignment]);

  // 显隐:切换时模糊焦点,复用的隐藏窗口不继承上次的焦点。
  useEffect(() => {
    if (!api) return;
    return api.onVisibilityChanged((payload) => {
      setWindowVisible(payload.visible);
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
  }, [api]);

  const sessionId = assignment?.sessionId ?? null;
  const subscribeBucket = useCallback(
    (onChange: () => void) =>
      subscribe((changedSessionId) => {
        if (changedSessionId === sessionId) onChange();
      }),
    [sessionId],
  );
  const getBucketSnapshot = useCallback(() => getBucket(sessionId), [sessionId]);
  const bucket = useSyncExternalStore(subscribeBucket, getBucketSnapshot);
  const hostedTabIds = useHostedTabIds();
  const contentReady = assignment !== null && (sessionId === null || bucket.hydrated);
  const isPresent = useCallback(
    (ref: SidebarTabWindowTabRef) => bucket.tabs.some((tab) => tab.id === ref.tabId),
    [bucket.tabs],
  );
  const presentTabs = useMemo(
    () => (assignment ? assignment.tabs.filter(isPresent) : []),
    [assignment, isPresent],
  );

  // presentation-ready:至少一个被指派页签在场 → main 可以展示窗口。
  useEffect(() => {
    if (presentationReadySentRef.current || !contentReady || presentTabs.length === 0) return;
    presentationReadySentRef.current = true;
    void api?.presentationReady().catch((err) => {
      log.warn('presentation-ready handshake failed', err);
    });
  }, [api, contentReady, presentTabs.length]);

  // 页签已不在桶里(本窗口内被关闭 / 别处关掉):请 main 从本窗口摘掉,不交回;
  // 最后一个离开时 main 销毁窗口。
  useEffect(() => {
    if (!assignment || !contentReady) return;
    let recheckDelay: number | null = null;
    const needRecheck = (ms: number) => {
      recheckDelay = recheckDelay === null ? ms : Math.min(recheckDelay, ms);
    };
    for (const ref of assignment.tabs) {
      if (isPresent(ref)) {
        seenRef.current.add(ref.tabId);
        continue;
      }
      if (reportedGoneRef.current.has(ref.tabId)) continue;
      // 关闭还在进行(乐观移除已生效、close IPC / 状态写入在途):此刻销毁 renderer 会让删除
      // 请求发不出去,记录留在数据库里下次又出现。等它收尾再判。
      if (isTabClosing(ref.tabId)) {
        needRecheck(150);
        continue;
      }
      // 刚搬入、还没在本窗口见到过的页签:数据库刷新可能还没回来,给一段宽限。
      if (!seenRef.current.has(ref.tabId)) {
        const waited = Date.now() - (assignedAtRef.current.get(ref.tabId) ?? 0);
        if (waited < NEW_TAB_GRACE_MS) {
          needRecheck(NEW_TAB_GRACE_MS - waited + 20);
          continue;
        }
      }
      reportedGoneRef.current.add(ref.tabId);
      void api?.closeForTab(ref.tabId).catch((err) => {
        reportedGoneRef.current.delete(ref.tabId);
        log.warn('close-for-tab for a closed tab failed', { tabId: ref.tabId, err });
      });
    }
    if (recheckDelay === null) return;
    const timer = window.setTimeout(() => setRecheck((n) => n + 1), recheckDelay);
    return () => window.clearTimeout(timer);
  }, [api, assignment, contentReady, isPresent, recheck]);

  const refFor = useCallback(
    (tabId: string) => assignment?.tabs.find((tab) => tab.tabId === tabId) ?? null,
    [assignment],
  );

  // 合并回侧边栏:只交回这个页签(不可持久化会话附内存态);窗口清空后 main 关窗。
  const mergeBackTab = useCallback(
    (tabId: string) => {
      const ref = refFor(tabId);
      if (!ref) return;
      const snapshot = getSingleTabSnapshot(ref.sessionId, tabId);
      // 多页签窗口合并回去后窗口往往还在:先把这个页签的浏览器 guest 释放掉,否则它在本窗口
      // 后台继续跑,主窗又按同一状态新建一份,两份页面写同一个页签状态。
      if (
        ref.sessionId &&
        getBucket(ref.sessionId).tabs.some((tab) => tab.id === tabId && tab.kind === 'web-browser')
      ) {
        browserWebviewPool.release(tabId);
      }
      void api?.mergeBack({ tabId, snapshot }).catch((err) => {
        log.warn('merge tab back failed', { tabId, err });
      });
    },
    [api, refFor],
  );

  // 关页签走与侧边栏同一条流程(插件 onBeforeClose / 确认拦截);页签真的消失后,
  // 上面的 effect 再请 main 摘掉。
  const closeHostedTab = useCallback(
    async (tabId: string) => {
      const ref = refFor(tabId);
      if (!ref?.sessionId) return;
      await closeTab(ref.sessionId, tabId);
      // closeTab 成功收尾后立刻重判:此时页签已真正关完,可以放心请 main 摘掉。
      setRecheck((n) => n + 1);
    },
    [refFor],
  );

  /** 原生关窗(红绿灯 / Windows X):关闭窗口里的全部页签;有被否决的就留着。 */
  const closeAllHostedTabs = useCallback(() => {
    if (!assignment) return;
    void (async () => {
      for (const ref of assignment.tabs) {
        try {
          await closeHostedTab(ref.tabId);
        } catch (err) {
          log.warn('close popped-out tab failed', { tabId: ref.tabId, err });
        }
      }
    })();
  }, [assignment, closeHostedTab]);

  useEffect(() => {
    if (!api) return;
    return api.onCloseRequested(() => closeAllHostedTabs());
  }, [api, closeAllHostedTabs]);

  // ⌘W / Ctrl+W:关闭当前页签(与侧边栏里 ⌘W 关当前页签同义)。
  useCloseShortcutShellOwner();
  useAppShortcut('close-tab-or-window', () => {
    if (activeTabId) {
      void closeHostedTab(activeTabId).catch((err) => {
        log.warn('close active popped-out tab failed', { tabId: activeTabId, err });
      });
    }
    return true;
  });

  // 「+」新建的页签:乐观登记为本窗口承载,并请 main 收编(主窗据广播不画它)。
  const handleTabCreated = useCallback(
    (tabId: string) => {
      addHostedTabId(tabId);
      // 不可持久化会话的新页签只存在于本 renderer:带上内存态,窗口崩溃时 main 才能把它交回。
      const snapshot = sessionId ? getSingleTabSnapshot(sessionId, tabId) : null;
      void api?.adoptTab({ tabId, sessionId, snapshot }).catch((err) => {
        log.warn('adopt new tab failed', { tabId, err });
      });
    },
    [api, sessionId],
  );

  const context = assignment?.context;
  const activeTab = activeTabId ? bucket.tabs.find((tab) => tab.id === activeTabId) : undefined;

  return (
    <div className="flex h-screen flex-col bg-content-area text-foreground">
      {/* 46px 自绘 chrome(与整栏子窗口 SidebarWindowLayout 同款):整条 drag region,
          mac 左端给红绿灯让位,中部是当前页签的标题,右端「合并回侧边栏」+ win 端窗口控件
          (关窗 = 关闭窗口里的全部页签,经 main 的原生关窗请求走回本组件)。 */}
      <div
        className="relative flex h-[46px] shrink-0 items-center border-b border-[var(--border-default)] bg-[var(--panel-bg)]"
        style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
      >
        <div className={isMac ? 'w-20 shrink-0' : 'w-3 shrink-0'} />
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <PanelRight size={14} className="shrink-0 text-[var(--text-tertiary)]" />
          <span className="truncate text-13 text-[var(--text-secondary)]">
            {activeTab ? (
              <TabTitleLabel tab={activeTab} sessionId={sessionId} />
            ) : (
              t('rightSidebar.tabWindow.title')
            )}
          </span>
        </div>
        <div
          className="flex shrink-0 items-center gap-1 pr-2"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          {activeTabId && (
            <button
              type="button"
              data-testid="sidebar-tab-window-merge-back"
              onClick={() => mergeBackTab(activeTabId)}
              title={t('rightSidebar.tabWindow.mergeBack')}
              aria-label={t('rightSidebar.tabWindow.mergeBack')}
              className="inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-12 text-[var(--titlebar-icon)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
            >
              <PanelRight size={14} />
              <span>{t('rightSidebar.tabWindow.mergeBack')}</span>
            </button>
          )}
        </div>
        {!isMac && (
          <div
            className="flex h-full shrink-0 items-center"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          >
            <WindowControls />
          </div>
        )}
      </div>

      <div className="relative flex flex-1 flex-col overflow-hidden">
        {assignment && (
          <RightSidebarShell
            sessionId={sessionId}
            workdir={context?.workdir ?? ''}
            remoteHostId={context?.remoteHostId ?? null}
            deviceLinkDeviceId={context?.deviceLinkDeviceId}
            shellVisible={windowVisible}
            isMac={isMac}
            hostsBottomDock={false}
            hostedTabIds={hostedTabIds}
            onMergeBackTab={mergeBackTab}
            onTabCreated={handleTabCreated}
            onActiveTabChange={setActiveTabId}
          />
        )}
        {(!assignment || presentTabs.length === 0) && (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-[var(--panel-bg)]">
            <span className="text-13 text-[var(--text-tertiary)]">
              {assignment && contentReady
                ? t('rightSidebar.tabWindow.closed')
                : t('rightSidebar.tabWindow.loading')}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
