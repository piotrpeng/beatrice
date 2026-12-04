/**
 * OrcaWorkerPanel —— 右侧栏「协同」tab 内的 worker-only 面板。
 *
 * 只承载 Worker 侧能力:worker 列表 / focus 切换 / 新建 / 归档 / 当前 focused worker
 * 会话流。Lead 主会话仍由普通 CCAgentSessionView 渲染,这里不复用 OrcaSplitView 的
 * 双栏布局与独立 resize/maximize。
 */
// Modified by the Kwork project.

import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Pencil } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { orcaWorkflowsFor } from '@/lib/makerTransport';
import { toast } from '@/lib/toast';
import { CCAgentSessionView } from './CCAgentSessionView';
import { CreateWorkerPopover } from './CreateWorkerPopover';
import { EditWorkerPopover, type EditWorkerForm } from './EditWorkerPopover';
import { WorkerListToolbar } from './RolePillDropdown';
import { useOrcaWorkerSelection } from './hooks/useOrcaWorkerSelection';
import { subscribeNewWorkerShortcut } from './lib/newWorkerShortcut';
import { WorkerQueuePopover } from './WorkerQueuePopover';
import type { ConversationSearchJump } from '../../../shared/conversationSearchJump';
import { isActiveWorkerStatus } from '../../../shared/orca-worker-status';

export interface OrcaWorkerPanelProps {
  leadSessionId: string;
  /** device-link controlled device that owns the Lead and its Worker team. */
  deviceId?: string;
  /** SSH 远程 Lead:worker 创建面板的模型清单按 SSH 口径过滤(见 CreateWorkerPopover.sshRemote)。 */
  sshRemote?: boolean;
  workingDir?: string | null;
  /** tab active && RSB 未折叠 && 窗口可见。挂载但不可见时不能清红点 / ack 消息。 */
  viewVisible: boolean;
  /** 重型聊天 snapshot 是否实时刷新；隐藏 keep-alive worker pane 会冻结 messages。 */
  chatRealtime?: boolean;
  focusWorkerSessionId?: string | null;
  focusWorkerHintRevision?: number;
  searchJump?: ConversationSearchJump | null;
  onFocusWorkerSessionIdConsumed?: (revision: number) => void;
  onSelectionIntentCleared?: (revision: number) => void;
  onSearchJumpConsumed?: () => void;
  /**
   * 分离侧栏窗口专用：合并回主窗口并在主窗协同 tab 选中该 Worker。分离窗只有收窄的
   * preload 和轻量入口，撑不起完整聊天视图，所以这里不嵌入 Worker 对话。
   */
  onViewWorkerInMainWindow?: (workerSessionId: string) => void;
}

function sameVisibleSessionPayload(
  a: string | string[] | null,
  b: string | string[] | null,
): boolean {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export function OrcaWorkerPanel({
  leadSessionId,
  deviceId,
  sshRemote,
  workingDir,
  viewVisible,
  chatRealtime = true,
  focusWorkerSessionId,
  focusWorkerHintRevision,
  searchJump,
  onFocusWorkerSessionIdConsumed,
  onSelectionIntentCleared,
  onSearchJumpConsumed,
  onViewWorkerInMainWindow,
}: OrcaWorkerPanelProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  // 分离窗只显示占位、不显示 Worker 对话：不能当作用户在看这个 Worker，
  // 否则「已完成」会被自动确认、提醒也会被清掉。
  const workerConversationVisible = viewVisible && !isSidebarWindow();
  const {
    workers,
    focusedWorker,
    activeWorkerCount,
    softLimit,
    hardLimit,
    refreshCreationState,
    selectedWorkerRecord,
    selectedWorkerId,
    workerSessionId,
    createOpen,
    setCreateOpen,
    handleCreateWorker,
    handleSwitchFocus,
    handleArchiveWorker,
  } = useOrcaWorkerSelection({
    leadSessionId,
    deviceId,
    viewVisible: workerConversationVisible,
    focusWorkerSessionId,
    focusWorkerHintRevision,
    searchJump,
    onFocusWorkerSessionIdConsumed,
    onSelectionIntentCleared,
  });
  const lastAgentIslandPayloadRef = useRef<string | string[] | null>(null);
  const [editOpen, setEditOpen] = useState(false);

  const handleOpenCreate = useCallback(async () => {
    const result = await refreshCreationState();
    if (result.status !== 'applied') {
      toast.error(t('newChat.collaboration.createWorkerRefreshFailed'));
      return;
    }
    const activeCount = result.workers.filter((worker) =>
      isActiveWorkerStatus(worker.status),
    ).length;
    if (result.hardLimit !== null && activeCount >= result.hardLimit) return;
    setCreateOpen(true);
  }, [refreshCreationState, setCreateOpen, t]);

  useEffect(() => {
    if (!viewVisible) return;
    let active = true;
    const unsubscribe = subscribeNewWorkerShortcut(async () => {
      // Refresh both worker status and authoritative collaboration settings so the shortcut
      // cannot bypass a newly reached or newly lowered hard limit.
      const result = await refreshCreationState();
      if (!active) return true;
      if (result.status !== 'applied') {
        toast.error(t('newChat.collaboration.createWorkerRefreshFailed'));
        return true;
      }
      const activeCount = result.workers.filter((worker) =>
        isActiveWorkerStatus(worker.status),
      ).length;
      if (result.hardLimit !== null && activeCount < result.hardLimit) setCreateOpen(true);
      return true;
    });
    return () => {
      // Prevent an in-flight refresh from opening the dialog after this panel stopped owning the
      // visible collaboration context. No intent is retained for a later mount.
      active = false;
      unsubscribe();
    };
  }, [refreshCreationState, setCreateOpen, t, viewVisible]);

  const handleSaveWorkerIdentity = useCallback(async (form: EditWorkerForm): Promise<boolean> => {
    if (!selectedWorkerRecord) return false;
    try {
      const result = await orcaWorkflowsFor(leadSessionId).updateWorkerIdentity({
        leadSessionId,
        workerId: selectedWorkerRecord.workerId,
        ...form,
      }) as { ok?: boolean; message?: string } | undefined;
      if (result?.ok === false) throw new Error(result.message ?? t('orca.editWorker.saveFailed'));
      await refreshCreationState();
      setEditOpen(false);
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('orca.editWorker.saveFailed'));
      return false;
    }
  }, [leadSessionId, refreshCreationState, selectedWorkerRecord, t]);

  useEffect(() => {
    // 上报平台无关:非 mac 无岛面,但主进程状态机照旧运行,侧栏完成绿点的抑制依赖它。
    // 可见性归属契约:协同 tab 真正可见时由 worker panel 上报 [lead, worker]；
    // 隐藏、切 tab 或折叠 RSB 时回落为 lead,避免和主 Lead 视图靠 effect 时序抢归属。
    // 分离窗只显示占位时对话并不可见，不能上报 worker。
    const visibleSessionIds =
      workerConversationVisible && workerSessionId && workerSessionId !== leadSessionId
        ? [leadSessionId, workerSessionId]
        : leadSessionId;
    if (!sameVisibleSessionPayload(lastAgentIslandPayloadRef.current, visibleSessionIds)) {
      lastAgentIslandPayloadRef.current = visibleSessionIds;
      void window.electronAPI?.agentIsland?.setVisibleSession?.(visibleSessionIds);
    }
  }, [leadSessionId, viewVisible, workerSessionId]);

  useEffect(() => {
    return () => {
      if (lastAgentIslandPayloadRef.current !== leadSessionId) {
        lastAgentIslandPayloadRef.current = leadSessionId;
        void window.electronAPI?.agentIsland?.setVisibleSession?.(leadSessionId);
      }
    };
  }, [leadSessionId]);

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-content-area">
      <div className="flex h-8 shrink-0 items-center border-b border-border/40 px-3 text-11 font-medium leading-none text-muted-foreground">
        <WorkerListToolbar
          leadSessionId={leadSessionId}
          worker={selectedWorkerRecord ?? focusedWorker}
          workers={workers}
          selectedWorkerId={selectedWorkerId}
          activeWorkerCount={activeWorkerCount}
          softLimit={softLimit}
          hardLimit={hardLimit}
          onSwitchFocus={handleSwitchFocus}
          onOpenCreate={() => void handleOpenCreate()}
          onOpenSettings={() => navigate('/settings?section=collaboration')}
          settingsEnabled={!isSidebarWindow()}
          onArchiveWorker={handleArchiveWorker}
          clearAttentionWhenVisible={workerConversationVisible}
          trailingActions={
            <WorkerQueuePopover
              leadSessionId={leadSessionId}
              workerRef={selectedWorkerId ?? undefined}
            />
          }
        />
        {selectedWorkerRecord && (
          <button
            type="button"
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-surface-hover hover:text-foreground"
            aria-label={t('orca.editWorker.title')}
            onClick={() => setEditOpen(true)}
          >
            <Pencil size={13} />
          </button>
        )}
      </div>
      <div className="chat-rail-compact min-h-0 flex-1">
        {workerSessionId && isSidebarWindow() ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-3 px-6 text-center">
            <p className="text-sm text-muted-foreground">
              {t('orca.split.workerHiddenInSeparateWindow')}
            </p>
            {onViewWorkerInMainWindow && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => onViewWorkerInMainWindow(workerSessionId)}
              >
                {t('orca.split.viewWorkerInMainWindow')}
              </Button>
            )}
          </div>
        ) : workerSessionId ? (
          <CCAgentSessionView
            key={workerSessionId}
            sessionIdProp={workerSessionId}
            compact
            orcaMode
            compactToolbar
            viewVisible={viewVisible}
            chatRealtime={chatRealtime}
            searchJumpProp={searchJump}
            onSearchJumpConsumed={onSearchJumpConsumed}
            navigationMode="sidebar-embedded"
            sidebarTargetSessionId={leadSessionId}
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
            {t('orca.split.waitingForWorker')}
          </div>
        )}
      </div>
      <EditWorkerPopover
        open={editOpen}
        worker={selectedWorkerRecord}
        onClose={() => setEditOpen(false)}
        onSave={handleSaveWorkerIdentity}
      />
      <CreateWorkerPopover
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreate={handleCreateWorker}
        deviceId={deviceId}
        sshRemote={sshRemote}
        workingDir={workingDir}
      />
    </div>
  );
}
