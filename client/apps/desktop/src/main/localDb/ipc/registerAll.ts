/**
 * chat-data-localization F2/F5：聚合注册所有 localDb IPC handlers + ensure-ready。
 *
 * 在 main 进程 `app.whenReady()` 后调用一次。
 *
 * 退出钩子：本文件**不**再注册——干净退出快照与 `closeDb` 由 main/index.ts 通过
 * lifecycle 统一编排（避免与 feishuBot.dispose 等其它清理 race）。
 */
// Modified by the Kwork project.

import { app, ipcMain } from 'electron';
import path from 'node:path';

import { closeDb, ensureReady, getCurrentUserId } from '../index';
import { getCurrentDbClientUserId, tryGetDbClient } from '../client/current';
import {
  registerSessionIpc,
} from './sessions';
import { registerMessageIpc } from './messages';
import { registerOrcaWorkflowIpc } from './orcaTeams';
import { registerSessionImportIpc } from './session-import';
import { registerSessionShareIpc } from './session-share';
import { registerRecentWorkdirsIpc } from './recentWorkdirs';
import { registerProjectAliasesIpc } from './projectAliases';
import { registerTaskTagsIpc } from './taskTags';
import { registerRightSidebarTabsIpc } from './rightSidebarTabs';
import { registerWorkspaceTerminalTabsIpc } from './workspaceTerminalTabs';
import { registerSubagentRunsIpc } from './subagentRuns';
import { registerDevSqliteVecIpc } from './dev/sqliteVec';
import { registerSearchIpc } from './search';
import { registerRemoteHistoryIpc } from './history';

import { createLogger } from '../../logger';
import { recordDesktopDevLocalDbStartupResult } from '../../devStartupStatus';
import { readCodexSubagentRecord } from '../../awb/codexSubagentRecord.js';
import { createOwnerEnsureCoordinator } from './ownerEnsureCoordinator';
import { replyToEnsureReady, type EnsureReadyReply } from '../ensureReadyReply.js';
import { reconcileSessionMediaRefsForDeletedSessions } from '../../cindy-media/sessionCleanup';
import { reconcileMediaRefCompensationsForOwner } from '../../cindy-media/refCompensationJournal';
import { setSessionRouteLockImplementation } from '../sessionRouteLock';
import { LOCAL_DATA_OWNER_ID } from '../../appSessionState';
import { ensureDialogueWorkspaceDir } from '../dialogueWorkspace';
import { isUiMockDataEnabled, seedUiMockData } from '../uiMockSeed';

const log = createLogger('registerAll');
const MEDIA_REF_COMPENSATION_BUSY_RETRY_MS = 12_000;

function startMediaRefCompensationReconcile(
  userId: string,
  client: NonNullable<ReturnType<typeof tryGetDbClient>>,
  isOwnerCurrent: () => boolean,
): void {
  const run = async (allowBusyRetry: boolean): Promise<void> => {
    if (!isOwnerCurrent()) return;
    const result = await reconcileMediaRefCompensationsForOwner({
      ownerId: userId,
      db: client.drizzle,
      isOwnerCurrent,
    });
    if (!allowBusyRetry || result.busy === 0 || !isOwnerCurrent()) return;
    const retry = setTimeout(() => {
      void run(false).catch((error) => {
        log.warn('delayed media reference compensation reconcile failed', {
          userId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }, MEDIA_REF_COMPENSATION_BUSY_RETRY_MS);
    retry.unref?.();
  };
  void run(true).catch((error) => {
    log.warn('media reference compensation reconcile failed', {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

export interface RegisterLocalDbIpcOpts {
  /** Current stable app-session owner. False makes queued/in-flight work stale. */
  isOwnerCurrent?: (userId: string) => boolean;
  /** Dispose any secondary DB client committed by a stale onReady callback. */
  discardStaleOwner?: (userId: string) => void | Promise<void>;
  /** ensureReady 打开/创建目标库前执行；失败时阻断，避免跳过认领后创建空库。 */
  beforeEnsureReady?: (userId: string) => void | Promise<void>;
  /** Serialize startup tombstone cleanup with task restore/start/send operations. */
  withSessionLock?: <T>(sessionId: string, task: () => Promise<T>) => Promise<T>;
  /**
   * 可选回调：localDb.ensureReady 成功（含已就绪复用路径）后触发。
   * 用途：启动依赖 localDb 的 host 单例（如 scheduler-host）。失败时协调器会
   * 丢弃已提交的 owner DB 并返回 DB_INIT_FAILED，允许 renderer 完整重试。
   *
   * 设计原因：scheduler-host 的 startScheduler 需要 localDb + maker 都 ready，
   * 二者就绪时序不固定（splash check-environment 走在 user login 前/后都可能）；
   * 在两个就绪事件源（registerMakerIpcsAfterSplash + 本回调）各调一次幂等的
   * startScheduler，谁后到谁负责真正启动。
   */
  onReady?: (userId: string) => void | Promise<void>;
}

export function registerLocalDbIpc(opts: RegisterLocalDbIpcOpts = {}): void {
  setSessionRouteLockImplementation(opts.withSessionLock ?? null);
  const runEnsureReady = createOwnerEnsureCoordinator({
    isOwnerCurrent: opts.isOwnerCurrent ?? (() => true),
    beforeEnsureReady: opts.beforeEnsureReady,
    ensureReady,
    onReady: async (userId) => {
      await opts.onReady?.(userId);
      const client = tryGetDbClient();
      if (
        !client ||
        getCurrentDbClientUserId() !== userId ||
        !(opts.isOwnerCurrent?.(userId) ?? true)
      ) {
        return;
      }
      const isReadyOwnerCurrent = (): boolean =>
        tryGetDbClient() === client &&
        getCurrentDbClientUserId() === userId &&
        (opts.isOwnerCurrent?.(userId) ?? true);
      if (isUiMockDataEnabled() && userId === LOCAL_DATA_OWNER_ID) {
        // Dev `--mock` sandbox: seed before the renderer lists tasks. Never block startup.
        try {
          const added = await seedUiMockData({
            db: client.drizzle,
            projectRoot: path.join(app.getPath('userData'), 'ui-mock', 'projects'),
            dialogueDir: ensureDialogueWorkspaceDir,
          });
          log.info('ui mock data seeded', { added });
        } catch (error) {
          log.warn('ui mock data seed failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        if (!isReadyOwnerCurrent()) return;
      }
      startMediaRefCompensationReconcile(userId, client, isReadyOwnerCurrent);

      const withSessionLock = opts.withSessionLock;
      const db = client.drizzle;
      void (async () => {
        if (!isReadyOwnerCurrent() || !withSessionLock) return;
        await reconcileSessionMediaRefsForDeletedSessions({
          db,
          isOwnerCurrent: isReadyOwnerCurrent,
          withSessionLock,
        });
      })().catch((error) => {
        log.warn('deleted task media reconcile failed', {
          userId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    },
    onReadyError: (userId, err) => {
      log.warn(
        JSON.stringify({
          event: 'localDb.ipc.ensure-ready.onReady.failed',
          userId,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    },
    discardReadyOwner: async (userId) => {
      // The queue prevents a newer IPC ensure from starting first. Keep the
      // identity check for non-IPC callers so stale cleanup never closes them.
      if (getCurrentUserId() === userId) closeDb();
      await opts.discardStaleOwner?.(userId);
    },
  });
  ipcMain.handle('local-db:ensure-ready', (_e, userId: unknown) =>
    replyToEnsureReady(userId, {
      run: (id) => runEnsureReady(id) as Promise<EnsureReadyReply>,
      record: recordDesktopDevLocalDbStartupResult as (result: EnsureReadyReply) => void,
      log,
    }));

  registerSessionIpc(getCurrentDbClientUserId);
  registerMessageIpc();
  registerRemoteHistoryIpc();
  registerSessionImportIpc();
  registerSessionShareIpc();
  registerOrcaWorkflowIpc();
  registerRecentWorkdirsIpc();
  registerProjectAliasesIpc();
  registerTaskTagsIpc();
  registerRightSidebarTabsIpc();
  registerWorkspaceTerminalTabsIpc();
  registerSubagentRunsIpc({ readCodexSubagentRecord });
  registerSearchIpc();
  registerDevSqliteVecIpc();
}
