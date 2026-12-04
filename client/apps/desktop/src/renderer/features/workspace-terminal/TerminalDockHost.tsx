/**
 * TerminalDockHost —— 终端停在底部时的横条宿主：页签行 + 内容区。
 *
 * 与右栏那条路的区别只在于「页签放在哪」：右栏把终端页签塞进 RSB 顶条那一行，底部
 * 横条自己就是那一行，所以它自己画页签。内容区两边共用 `WorkspaceTerminalPanel`。
 *
 * 只有**一个**宿主在渲染：谁挂由 `useTerminalDock().dock` 决定 —— 同一个 xterm 实例
 * 只能有一个 DOM 宿主（xtermPool 一个 entry 一个 root element），两处同时挂会把输出
 * 写进不可见的那一份。
 *
 * 高度不持久化，收起后回来用默认高度 —— 纯视图态，不做跨重启记忆。
 */

import { useEffect, useMemo, useState } from 'react';
import { Terminal as TerminalIcon, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { WorkspaceTerminalPanel } from './WorkspaceTerminalPanel';
import { WorkspaceTerminalTabs } from './WorkspaceTerminalTabs';
import {
  activateTerminal,
  closeTerminalAndDispose,
  createTerminal,
  useWorkspaceTerminalBucket,
} from './actions';
import { useTerminalDock } from './useTerminalDock';
import {
  SidebarTabOverview,
  type TabOverviewItem,
} from '../right-sidebar/TabOverview';

const DEFAULT_HEIGHT_PX = 280;
const MIN_HEIGHT_PX = 120;

/**
 * 进行中拖拽的中止器：拖拽的 rAF 句柄与监听器都长在 onPointerDown 的闭包里，组件
 * 卸载够不着它们。onPointerDown 时登记，卸载时调用 —— 拖拽中途宿主被摘掉（切宿主、
 * 收起面板等）时，挂着的 rAF 不在卸载后再 setState，监听器也不留在 window 上。
 */
let abortActiveDockDrag: (() => void) | null = null;

interface Props {
  workdir: string;
  remoteHostId: string | null;
}

export function TerminalDockHost({ workdir, remoteHostId }: Props) {
  const { t } = useTranslation();
  const { dock, open, setDock, hide } = useTerminalDock();
  const { workspaceKey, bucket } = useWorkspaceTerminalBucket(workdir);
  const [height, setHeight] = useState(DEFAULT_HEIGHT_PX);

  // 拖拽中断兜底：宿主卸载（收起 / 切到右栏宿主）时若还有拖拽挂着，立即中止 ——
  // 取消 rAF、摘掉 window 上的监听器。正常松手走 onUp 自己的清理，这里只在
  // 「卸载时还挂着」的异常路径生效。
  useEffect(() => {
    return () => {
      abortActiveDockDrag?.();
      abortActiveDockDrag = null;
    };
  }, []);

  const overviewItems = useMemo<TabOverviewItem[]>(() => {
    if (!bucket.hydrated) return [];
    const activeTabId = bucket.activeTabId ?? bucket.tabs[0]?.id ?? null;
    return bucket.tabs.map((tab, index) => {
      const title = t('rightSidebar.terminal.tabOrdinal', { n: index + 1 });
      return {
        id: tab.id,
        icon: <TerminalIcon size={13} />,
        title,
        searchText: title,
        active: tab.id === activeTabId,
        openedAt: tab.createdAt,
        onActivate: () => {
          if (workspaceKey) activateTerminal(workspaceKey, tab.id);
        },
        onClose: () => {
          if (workspaceKey) void closeTerminalAndDispose(workspaceKey, tab.id);
        },
      };
    });
  }, [bucket, t, workspaceKey]);

  // 面板显隐是全局视图态，但终端归当前工作区；切到没有终端的工作区时不能
  // 留下一块空的底部面板。切回原工作区后仍由同一份 dock 状态恢复显示。
  if (dock !== 'bottom' || !open || !bucket.hydrated || bucket.tabs.length === 0) return null;

  return (
    <div
      // 高度用它自己那条约 1px 的顶边拖动：拖拽目标太细会让用户骂人，所以留 4px
      // 命中区（视觉仍是 1px 边框）。
      className="relative flex shrink-0 flex-col border-t border-[var(--border-default)] bg-[var(--panel-bg)]"
      style={{ height: Math.max(MIN_HEIGHT_PX, height) }}
      data-testid="terminal-dock-bottom"
    >
      <div
        role="separator"
        aria-orientation="horizontal"
        className="absolute -top-1 left-0 right-0 h-2 cursor-row-resize"
        onPointerDown={(event) => {
          // 拖高每秒能来上百条 pointermove，逐条 setState 就是逐条重渲染整个宿主
          // （页签行 + xterm 内容区同帧陪跑）。这里只记 latest pointer + 排一个 rAF：
          // 一帧无论滚过多少条 move，布局最多更新一次（提交的是最新位置）。rAF 句柄
          // 收进局部变量，结束时同步提交 + 取消尾巴 + 摘监听，卸载（useEffect）与
          // 拖拽结束两条路径都收干净。
          const startY = event.clientY;
          const startHeight = height;
          let latestClientY = startY;
          let frame = 0;

          const commit = (clientY: number) => {
            setHeight(startHeight - (clientY - startY));
          };

          const endDrag = () => {
            if (frame) cancelAnimationFrame(frame);
            frame = 0;
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            abortActiveDockDrag = null;
          };

          const onMove = (move: PointerEvent) => {
            latestClientY = move.clientY;
            if (frame) return; // 这一帧已经有排好的提交，只刷新 latest 即可
            frame = requestAnimationFrame(() => {
              frame = 0;
              commit(latestClientY);
            });
          };

          const onUp = (up: PointerEvent) => {
            // 同步提交最终值：尾巴不等 rAF —— 拖完立刻收起时那一帧可能永远不来，
            // 等 rAF 就是丢最后位置。之后取消尾巴、摘监听。
            commit(up.clientY);
            endDrag();
          };

          endDrag(); // 若上一次拖拽还挂着（指针丢失没触发 up），先收干净再开新的
          abortActiveDockDrag = endDrag;
          window.addEventListener('pointermove', onMove);
          window.addEventListener('pointerup', onUp);
        }}
      />
      {/* 页签行 —— 与右栏那些页签同一套外观（同一个 pill 变体、同高、同贴底对齐），
          两种宿主看起来是同一件东西搬了个位置。空的不画，免得没终端时留一条空横条。 */}
      {workspaceKey && bucket.hydrated && bucket.tabs.length > 0 && (
        <div
          data-testid="terminal-dock-tabs"
          className="flex h-8 shrink-0 items-end gap-1 border-b border-[var(--border-default)] px-2"
        >
          {/* 总览入口在横滑容器之外、最左端（与右栏同款布局）—— 页签横向滚动时
              它不该跟着滚走。 */}
          <SidebarTabOverview items={overviewItems} />
          {/* 页签那条横滑容器：组占满这里（w-full），页签从定基准分摊、收窄到 60px
              底线还装不下才横滚（与右栏同一套口径）。 */}
          <div className="flex min-w-0 flex-1 items-end overflow-x-auto scrollbar-hide">
            <WorkspaceTerminalTabs
              bucket={bucket}
              pillVariant="chip"
              onActivate={(tabId) => activateTerminal(workspaceKey, tabId)}
              onClose={(tabId) => void closeTerminalAndDispose(workspaceKey, tabId)}
              onAdd={() => void createTerminal(workspaceKey)}
              dock={dock}
              onDockChange={setDock}
            />
          </div>
          {/* 收起面板 —— 钉在横条最右端（ZCode 终端面板同款：面板收起是面板自己的
              一个常驻按钮，不藏在页签右键菜单里）。只收面板、不杀终端，与顶栏的
              终端开关走同一份 dock state，两处看到的状态永远一致。 */}
          <button
            type="button"
            aria-label={t('rightSidebar.terminal.hidePanel')}
            title={t('rightSidebar.terminal.hidePanel')}
            onClick={hide}
            className="mb-1 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--titlebar-icon)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <X size={13} />
          </button>
        </div>
      )}
      <WorkspaceTerminalPanel
        workdir={workdir}
        remoteHostId={remoteHostId}
        // 底部横条打开就是「在看终端」，页签切的是看哪一条。
        active
        className={cn('min-h-0 flex-1')}
      />
    </div>
  );
}
