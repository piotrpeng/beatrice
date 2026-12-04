/**
 * orca-workers plugin —— 右侧栏「协同」tab。
 *
 * 协同 tab 不出现在 AddTabDropdown;只由 reveal / ensure 入口自动创建。
 * 关闭 tab 等价于结束协同,由 TabBody 注册 close interceptor 弹确认并执行
 * disableOrca；body 未挂载时 onBeforeClose fail-closed,拒绝误关协同。
 */
// Modified by the Kwork project.

import { useCallback, useEffect, useMemo, useRef } from 'react';
import { UsersRound } from 'lucide-react';
import type { TFunction } from 'i18next';

import { OrcaWorkersAttentionIcon } from './OrcaWorkersAttentionIcon';
import { useCCSessions } from '@/hooks/useCCSessions';
import { useRemoteProjectSessions } from '@/features/device-link/remoteProjectsStore';
import { OrcaWorkerPanel } from '@/features/cc-agent/OrcaWorkerPanel';
import { useOrcaWorkerAttentionByLeadIds } from '@/features/cc-agent/hooks/useOrcaWorkerAttentionWatcher';
import { useStopOrcaCollab } from '@/features/cc-agent/hooks/useStopOrcaCollab';
import {
  revalidateActiveWorkerSettings,
  revalidateActiveWorkersProjection,
  useWorkerProjectionOwner,
} from '@/features/cc-agent/hooks/workerProjectionStore';
import { mergeSessionSources } from '@/features/cc-agent/lib/mergeSessionSources';
import { useDocumentVisible, useWindowVisible } from '@/hooks/useWindowVisible';
import { isOrcaLeadSession } from '@/lib/orcaSessionIdentity';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import * as sessionService from '@/lib/sessionService';
import { createLogger } from '@/lib/logger';
import { SidebarHostSessionProvider } from '../../lib/sidebarHostSession';
import { registerTabKind } from '../../registry';
import { hasTabCloseInterceptor } from '../../store';
import type { TabKindPlugin } from '../../types';
import { mergeSidebarWindowBack } from '../../lib/mergeSidebarWindowBack';
import {
  clearOrcaWorkersSelectionIntent,
  consumeOrcaWorkersFocusHint,
  consumeOrcaWorkersSearchJump,
  hydrateOrcaWorkersState,
  writeOrcaWorkersFocusIntent,
  type OrcaWorkersState,
} from './actions';
import { getOrcaWorkersCloseDecision } from './closeDecision';

const log = createLogger('OrcaWorkersPlugin');

function OrcaWorkersTabPillTitle({ t }: { state: OrcaWorkersState; t: TFunction }) {
  return <>{t('rightSidebar.tabs.kinds.collaboration')}</>;
}

function OrcaWorkersTabPillIcon({
  sessionId,
  active,
}: {
  state: OrcaWorkersState;
  sessionId: string | null;
  active: boolean;
}) {
  return <OrcaWorkersAttentionIcon sessionId={sessionId} active={active} />;
}

function OrcaWorkersTabBody({
  state,
  ctx,
  active,
  shellVisible = true,
}: {
  state: OrcaWorkersState;
  ctx: Parameters<TabKindPlugin<OrcaWorkersState>['TabBody']>[0]['ctx'];
  active?: boolean;
  shellVisible?: boolean;
}) {
  useWorkerProjectionOwner(ctx.sessionId);
  const windowVisible = useWindowVisible(Boolean(active && shellVisible));
  const documentVisible = useDocumentVisible(Boolean(active && shellVisible));
  const viewVisible = Boolean(active && shellVisible && windowVisible);
  const chatRealtime = Boolean(active && shellVisible && documentVisible);
  const detachedLeadSessionIds = useMemo(
    () => (isSidebarWindow() ? [ctx.sessionId] : []),
    [ctx.sessionId],
  );
  useOrcaWorkerAttentionByLeadIds(
    detachedLeadSessionIds,
    viewVisible ? ctx.sessionId : undefined,
  );
  const { sessions, isLoading } = useCCSessions();
  const remoteSessions = useRemoteProjectSessions();
  const leadSession =
    mergeSessionSources(sessions, remoteSessions).find(
      (candidate) => candidate.id === ctx.sessionId,
    ) ?? null;
  const closeDecision = getOrcaWorkersCloseDecision({ isLoading, leadSession });
  const { requestStop } = useStopOrcaCollab({
    leadSessionId: ctx.sessionId,
    navigateOnSuccess: false,
  });
  const closeHandler = useCallback(() => {
    if (closeDecision === 'close') return true;
    if (closeDecision === 'stop-team') return requestStop();
    return false;
  }, [closeDecision, requestStop]);

  useEffect(() => ctx.setCloseInterceptor(closeHandler), [closeHandler, ctx]);
  useEffect(() => {
    if (!active || !shellVisible || !windowVisible) return;
    void revalidateActiveWorkersProjection(ctx.sessionId);
    void revalidateActiveWorkerSettings(ctx.sessionId);
  }, [active, ctx.sessionId, shellVisible, windowVisible]);

  // 分离窗合并回主窗期间，本窗不消费刚写入的 Worker 意图：消费会把意图清掉并落库，
  // 主窗重新水合时就读不到要选中的 Worker 了。
  const mergingBackRef = useRef(false);
  const handleFocusWorkerSessionIdConsumed = useCallback(
    (revision: number) => {
      if (mergingBackRef.current) return;
      // 消费 string 只清 payload、不递增 revision；hook 因而保留刚建立的 pin。
      // 外部显式 null 会经 actions 递增 revision，mounted hook 才会立即清 pin。
      void consumeOrcaWorkersFocusHint(ctx.sessionId, ctx.tabId, revision).catch((err) => {
        log.warn('consume focus worker hint failed', err);
      });
    },
    [ctx],
  );
  const handleViewWorkerInMainWindow = useCallback(
    (workerSessionId: string) => {
      if (mergingBackRef.current) return;
      mergingBackRef.current = true;
      void (async () => {
        let revision: number | null = null;
        try {
          // 先等意图写完(可持久化会话落库)，再交接；主窗收回后据此选中该 Worker。
          revision = await writeOrcaWorkersFocusIntent(ctx.sessionId, ctx.tabId, workerSessionId);
          await mergeSidebarWindowBack(ctx.sessionId);
        } catch (err) {
          mergingBackRef.current = false;
          log.warn('view worker in main window failed', err);
          // 本窗的选择 hook 对同一 revision 只回调一次消费，合并期间那次被跳过了；
          // 合并失败时补消费，免得这条意图留在 tab 状态里，下次挂载又被重放。
          if (revision !== null) handleFocusWorkerSessionIdConsumed(revision);
        }
      })();
    },
    [ctx, handleFocusWorkerSessionIdConsumed],
  );
  const handleSearchJumpConsumed = useCallback(() => {
    void consumeOrcaWorkersSearchJump(
      ctx.sessionId,
      ctx.tabId,
      state.focusWorkerHintRevision ?? 0,
    ).catch((err) => {
      log.warn('consume worker search jump failed', err);
    });
  }, [ctx, state.focusWorkerHintRevision]);
  const handleSelectionIntentCleared = useCallback(
    (revision: number) => {
      void clearOrcaWorkersSelectionIntent(ctx.sessionId, ctx.tabId, revision).catch((err) => {
        log.warn('clear worker selection intent failed', err);
      });
    },
    [ctx],
  );

  return (
    // 内嵌 worker 流里的审查等入口据此把 RSB tab 开到 lead 的可见桶,
    // 而不是 worker 自己的(协同视图下不可见的)桶。
    <SidebarHostSessionProvider sessionId={ctx.sessionId}>
    <OrcaWorkerPanel
      leadSessionId={ctx.sessionId}
      deviceId={leadSession?.deviceLinkDeviceId}
      // SSH 远程 Lead:worker 创建面板按 SSH 口径过滤模型清单(与 main 侧
      // remote-worker guard 同规则,codex review R28)。
      sshRemote={!!leadSession?.remoteHostId}
      workingDir={leadSession?.workingDir ?? null}
      viewVisible={viewVisible}
      chatRealtime={chatRealtime}
      focusWorkerSessionId={state.focusWorkerSessionId}
      focusWorkerHintRevision={state.focusWorkerHintRevision}
      searchJump={state.searchJump}
      onFocusWorkerSessionIdConsumed={handleFocusWorkerSessionIdConsumed}
      onSelectionIntentCleared={handleSelectionIntentCleared}
      onSearchJumpConsumed={handleSearchJumpConsumed}
      onViewWorkerInMainWindow={handleViewWorkerInMainWindow}
    />
    </SidebarHostSessionProvider>
  );
}

const plugin: TabKindPlugin<OrcaWorkersState> = {
  kind: 'orca-workers',
  menu: {
    kind: 'orca-workers',
    labelKey: 'rightSidebar.tabs.kinds.collaboration',
    icon: UsersRound,
    order: 18,
    enabled: true,
    hiddenFromMenu: true,
    singleton: true,
  },
  TabPillTitle: OrcaWorkersTabPillTitle,
  TabPillIcon: OrcaWorkersTabPillIcon,
  TabBody: OrcaWorkersTabBody,
  defaultState: () => ({}),
  hydrateState: hydrateOrcaWorkersState,
  onBeforeClose: async (_state, ctx) => {
    if (hasTabCloseInterceptor(ctx.tabId)) return true;
    const leadSession = await sessionService.get(ctx.sessionId).catch(() => null);
    if (leadSession && !isOrcaLeadSession(leadSession)) return true;
    return false;
  },
};

registerTabKind(plugin as unknown as TabKindPlugin, import.meta.hot);
