/**
 * WorkspaceTerminalPanel —— 一个工作区终端的**渲染体**（内容区，不含页签）。
 *
 * 页签不在这里：终端页签上提到宿主的页签行里去了（右栏那条顶条 / 底部横条），由
 * `WorkspaceTerminalTabs` 渲染。本组件只负责把 active 那条终端的 xterm 挂出来，
 * 其余保挂在 DOM 里切可见性（切页签不重建 xterm / 不丢 scrollback）。
 *
 * 因此它需要的信息比页签少得多，只有 `workdir` 定位工作区 + `active` 决定显示哪条。
 * 同一个组件被两种宿主各挂一次（谁挂由停靠偏好决定，不会同时挂 —— 一个 xterm 实例
 * 只能有一个 DOM 宿主）。
 */

import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import type { TabKindHostContext } from '../right-sidebar/types';
import { TabBodyErrorBoundary } from '../right-sidebar/TabBodyErrorBoundary';
import { LazyTerminalTabBody as TerminalTabBody } from './LazyTerminalTabBody';
import { hydrateTerminalState } from './terminalState';
import { patchTerminalState } from './store';
import { closeTerminalAndDispose, useWorkspaceTerminalBucket } from './actions';

interface Props {
  /** 当前会话的工作目录，用来算工作区（`awb://<名字>` / `ssh://<主机>/<目录>`）。 */
  workdir: string;
  remoteHostId: string | null;
  /** 是否显示终端。false 时仍挂载（保 scrollback），只是 hidden。 */
  active: boolean;
  /**
   * 整个宿主面板是否可见。右栏宿主传 RightSidebar 的 `!displayCollapsed`——折叠时
   * 面板宽度是 0 但内容不 unmount，`false → true` 这一跳用来在 TerminalTabBody 里
   * 补一次 fit + resize（见该文件顶部注释）。底部横条宿主收起就整体 unmount，没有
   * 这种中间态，缺省 true 即可，不用传。
   */
  shellVisible?: boolean;
  /**
   * 终端**成功**退出时是否自动关掉这条页签。缺省开启 —— 主窗口两个宿主都支持
   * 「关掉这一条」。独立子窗口等没有这个语义的宿主不传。
   */
  autoCloseOnSuccess?: boolean;
  className?: string;
}

export function WorkspaceTerminalPanel({
  workdir,
  remoteHostId,
  active,
  shellVisible = true,
  autoCloseOnSuccess = true,
  className,
}: Props) {
  const { t } = useTranslation();
  const { workspaceKey, bucket } = useWorkspaceTerminalBucket(workdir);

  if (!workspaceKey) {
    // 本机路径 / workdir 未解析：产品模式下没有「本机终端」，如实说明而不是给个
    // 打不开的按钮。
    return (
      <div
        className={cn(
          'flex flex-1 items-center justify-center px-4 text-center text-12 text-[var(--text-tertiary)]',
          className,
        )}
      >
        {t('rightSidebar.terminal.noWorkspace')}
      </div>
    );
  }

  const activeTabId = bucket.activeTabId ?? bucket.tabs[0]?.id ?? null;

  return (
    <div className={cn('relative flex min-h-0 flex-1 flex-col overflow-hidden', className)}>
      {!bucket.hydrated
        ? null
        : bucket.tabs.map((tab) => {
            const isActive = tab.id === activeTabId && active;
            return (
              <WorkspaceTerminalBody
                key={tab.id}
                tabId={tab.id}
                state={tab.state}
                active={isActive}
                shellVisible={shellVisible}
                workspaceKey={workspaceKey}
                workdir={workdir}
                remoteHostId={remoteHostId}
                autoCloseOnSuccess={autoCloseOnSuccess}
              />
            );
          })}
    </div>
  );
}

/**
 * 单条终端的 body —— 复用 RSB 那个 TerminalTabBody，只把 ctx 换成接工作区 store 的
 * 版本（patchState 走 patchTerminalState）。这样终端本身的 create/write/resize/
 * 退出 overlay 只有一份实现。
 */
function WorkspaceTerminalBody({
  tabId,
  state,
  active,
  shellVisible,
  workspaceKey,
  workdir,
  remoteHostId,
  autoCloseOnSuccess,
}: {
  tabId: string;
  state: unknown;
  /** 面板整体可见**且**它是本工作区的 active 终端（决定 fit / focus 时机）。 */
  active: boolean;
  /** 转发给 TerminalTabBody —— 见该 prop 上的注释。 */
  shellVisible: boolean;
  workspaceKey: string;
  workdir: string;
  remoteHostId: string | null;
  autoCloseOnSuccess: boolean;
}) {
  const { t } = useTranslation();
  const ctx = useMemo<TabKindHostContext>(
    () => ({
      tabId,
      sessionId: '',
      workdir,
      remoteHostId,
      // TerminalTabBody 只用 patchState / tabId / workdir / remoteHostId，
      // 其余字段是 RSB 契约的形状要求，这里给安全的空实现。
      patchState: (patch: unknown) => {
        patchTerminalState(workspaceKey, tabId, (current) => {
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
        });
      },
      onVisibilityChange: () => {},
      setCloseInterceptor: () => () => {},
    }),
    [remoteHostId, tabId, workdir, workspaceKey],
  );

  const handleExitedSuccessfully = useMemo(
    () =>
      autoCloseOnSuccess
        ? () => {
            void closeTerminalAndDispose(workspaceKey, tabId);
          }
        : undefined,
    [autoCloseOnSuccess, tabId, workspaceKey],
  );

  // 行里的 state 可能来自更早版本 —— 交给 hydrate 收窄，别让渲染体读 undefined。
  const hydrated = useMemo(() => hydrateTerminalState(state), [state]);
  return (
    <div className={active ? 'flex min-h-0 flex-1 flex-col overflow-hidden' : 'hidden'}>
      <TabBodyErrorBoundary tabId={tabId} tabKind="terminal" t={t}>
        <TerminalTabBody
          state={hydrated}
          ctx={ctx}
          active={active}
          shellVisible={shellVisible}
          onExitedSuccessfully={handleExitedSuccessfully}
        />
      </TabBodyErrorBoundary>
    </div>
  );
}
