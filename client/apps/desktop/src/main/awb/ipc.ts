import { BrowserWindow, dialog, ipcMain } from 'electron';
import { showOpenDialog } from '../openDialog.js';
import fs from 'node:fs';

import type { AgentKind } from '@cindy/maker-core';

import type { AwbPublicSnapshot, AwbSignedOutReason } from '../../shared/awbProfile.js';
import { isAwbProductModeEnabled } from '../../shared/awbProductMode.js';
import { getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { AwbHttpClient, AwbHttpError } from './httpClient.js';
import { createAwbNodeClient, getPersonalUsageHistory, getPersonalUsageTaskRanking, getPersonalUsageTaskTotals, getNodeUsage, loginAwb, logoutAwbSession } from './controlPlane.js';
import { readAwbSessionIdBindings } from './chatTransport.js';
import { InvalidAwbControlPlaneUrlError, normalizeAwbControlPlaneUrl } from './controlPlaneUrl.js';
import { awbEnsureWorkspace } from './sessionBridge.js';
import {
  bumpAwbCredentialsGeneration,
  clearAwbSessionCredentials,
  markAwbError,
  markAwbOk,
  onAwbSessionCredentialsChanged,
  readAwbSessionCredentials,
  readAwbPublic,
  readAwbState,
  resolveAwbControlPlaneUrl,
  saveAwbSessionCredentials,
} from './store.js';
import { importLocalFolderAsWorkspace } from './importLocalFolder.js';
import { recordAwbModelCatalog, resetAwbModelCatalogSnapshot } from './modelCatalogSnapshot.js';
import { applyModelChoiceReconcile } from './applyModelChoiceReconcile.js';
import { findPluginPackageRoot, zipDirectoryContents } from '../skillhub/zipDirectory.js';
import { validatePluginDirectory, validatePluginZip } from '../skillhub/validatePluginPackage.js';
import { addPackage, listLocalPackages, type AddPackageRequest } from './packageAdd.js';
import {
  awbInstallPluginPackage,
  awbListPlugins,
  awbSetPluginEnabled,
  awbUninstallPlugin,
  clearAwbScanResultCache,
} from './fsBridge.js';
import { disposeRemoteTerminalSessions } from '../maker-ipc/terminal-handlers.js';
import { dropEmployeeTickets } from './nodeScope.js';
import { createLogger } from '../logger.js';
import { onAwbReachabilityChange } from './reachability.js';
import { cancelQuotaAutoResume } from './quotaAutoResume.js';

const log = createLogger('awb/ipc');

export const AWB_CHANGED_CHANNEL = 'awb:changed';

let registered = false;
let loginPending = false;

function assertAwbLoginAllowed(): void {
  if (isAwbProductModeEnabled()
    && (getActiveAppSession().mode !== 'signed-out' || isAppSessionBoundaryPending())) {
    throwIpcError('PRECONDITION_FAILED', '请先退出当前账号');
  }
}

function broadcast(snap: AwbPublicSnapshot): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
    try {
      win.webContents.send(AWB_CHANGED_CHANNEL, snap);
    } catch {
      // ignore
    }
  }
}

/**
 * 清掉本机这份 AWB 登录态和挂在它上面的运行时（远端终端、文件监听、会话映射、缓存）。
 * 凭证最先同步清掉：之后不会再有请求拿这枚票出去。
 */
async function clearLocalAwbSession(
  signedOutReason: AwbSignedOutReason | null,
): Promise<AwbPublicSnapshot> {
  const snap = clearAwbSessionCredentials(signedOutReason);
  // 这个账号的 /term、/ssh-term WS 是用它自己的票建的,服务端不会因为客户端登出就主动断线。
  disposeRemoteTerminalSessions();
  dropEmployeeTickets();
  bumpAwbCredentialsGeneration();
  clearAwbScanResultCache();
  resetAwbModelCatalogSnapshot();
  const { clearAwbSessionMap } = await import('./chatTransport.js');
  const { awbWebSocketWatchRegistry } = await import('../file-browser/awb-watch.js');
  awbWebSocketWatchRegistry.stopAll();
  await clearAwbSessionMap();
  broadcast(snap);
  return snap;
}

/**
 * 登录态被 Server 作废（账号停用 / 在别处退出 / 改密码 / 票过期太久）的唯一入口：
 * 清本机登录态，并经 authManager.invalidateSession 回到登录页、弹出原因。
 * 由 refreshAwbSession 在控制面换票回 401 时调用 —— 节点 HTTP、各 WS 桥遇到 401/4401
 * 都先换票，所以任何一处发现被吊销都汇到这里。
 *
 * `rejectedToken` 是控制面刚拒掉的那枚票：等待期间用户可能已重新登录，新票不能被旧失败
 * 清掉。这枚票已被控制面确定性拒绝，对共享同一 userData 的每个实例都是死票，passive
 * 实例清掉它不算销毁 primary 的凭证。
 */
export async function expireAwbSession(
  reason: AwbSignedOutReason,
  rejectedToken: string,
): Promise<void> {
  if (readAwbSessionCredentials()?.nodeAccessToken !== rejectedToken) return;
  log.warn('AWB session rejected by control plane; signing out', { reason });
  const signedIn = getActiveAppSession().mode !== 'signed-out';
  const cleared = clearLocalAwbSession(reason);
  // 登录页上（signed-out）恢复旧会话时撞到的：只清凭证、记原因，登录页自己显示，不再弹窗。
  if (signedIn) {
    const { invalidateSession } = await import('../authManager.js');
    // 不 await：teardown 可能要等正卡在这次换票上的调用收尾。
    void invalidateSession(reason);
  }
  await cleared;
}

/** Session credentials 未变化但 Server workspace 列表变化时，复用同一通道让 renderer 重拉。 */
export function broadcastAwbWorkspaceChanged(): void {
  broadcast(readAwbPublic());
}

export async function clearAndRevokeAwbSession() {
  const credentials = readAwbSessionCredentials();
  const snapshot = await clearLocalAwbSession(null);
  let revoked = false;
  if (credentials) {
    try {
      await logoutAwbSession(credentials);
      revoked = true;
    } catch {
      // 服务端不可达或票已被吊销时，本地仍然可以退出。
    }
  }
  const { setTeamUnreadCount } = await import('../appBadgeService.js');
  setTeamUnreadCount(0);
  return { revoked, snapshot };
}

export function registerAwbIpc(
  logout = clearAndRevokeAwbSession,
  enterAccount?: () => Promise<unknown>,
): void {
  if (registered) return;
  registered = true;

  // 连通状态翻转时推一次快照：离线横幅不轮询，全靠这条。
  onAwbReachabilityChange(() => broadcast(readAwbPublic()));
  // 自动换票也可能把账号迁到另一节点，所有渲染窗口都要收到新的节点身份。
  onAwbSessionCredentialsChanged(() => broadcast(readAwbPublic()));

  ipcMain.handle('awb:get', (event) => {
    assertTrustedAppRendererEvent(event);
    return readAwbPublic();
  });

  ipcMain.handle(
    'awb:login',
    async (event, operatorRaw: unknown, passwordRaw: unknown, serverUrlRaw: unknown) => {
      assertTrustedAppRendererEvent(event);
      assertAwbLoginAllowed();
      const operator = typeof operatorRaw === 'string' ? operatorRaw.trim() : '';
      const password = typeof passwordRaw === 'string' ? passwordRaw : '';
      if (!operator) throwIpcError('INVALID_PARAMS', '账号必填');
      if (!password) throwIpcError('INVALID_PARAMS', '密码必填');
      let controlPlaneUrl: string;
      try {
        controlPlaneUrl = normalizeAwbControlPlaneUrl(serverUrlRaw);
      } catch (e) {
        const message =
          e instanceof InvalidAwbControlPlaneUrlError ? e.message : '服务器地址无效';
        throwIpcError('INVALID_PARAMS', message);
      }
      if (loginPending) throwIpcError('PRECONDITION_FAILED', '登录正在进行中');
      loginPending = true;
      const scope = getActiveAppSession().generation;
      try {
        const previous = readAwbSessionCredentials();
        const previousUrl = previous
          ? resolveAwbControlPlaneUrl(previous, readAwbState().lastControlPlaneUrl)
          : '';
        if (previous && previousUrl !== controlPlaneUrl) {
          try {
            await logoutAwbSession(previous);
          } catch {
            // 旧 CP 不可达时不阻塞改连新地址。
          }
        }
        const credentials = await loginAwb(operator, password, controlPlaneUrl);
        const { clearAwbSessionMap } = await import('./chatTransport.js');
        const { awbWebSocketWatchRegistry } = await import('../file-browser/awb-watch.js');
        assertAwbLoginAllowed();
        if (getActiveAppSession().generation !== scope) {
          throwIpcError('PRECONDITION_FAILED', 'Kwork 账号已切换，请重试');
        }
        // 身份（controlPlaneUrl + operator）真的换了才关远端终端 —— 掉线后用新密码
        // 重登同一账号不该打断正在跑的 shell。旧凭证为空（首次登录 / 登出后干净登录）
        // 时 previous 就是 null，不用管：要关的终端登出那一步已经关过了。
        if (previous && (previousUrl !== controlPlaneUrl || previous.user !== credentials.user || previous.operator !== credentials.operator)) {
          disposeRemoteTerminalSessions();
          // 员工工位票是上一个账号的管理权限签出来的
          dropEmployeeTickets();
        }
        bumpAwbCredentialsGeneration();
        clearAwbScanResultCache();
        resetAwbModelCatalogSnapshot();
        awbWebSocketWatchRegistry.stopAll();
        await clearAwbSessionMap();
        assertAwbLoginAllowed();
        const snap = saveAwbSessionCredentials(credentials);
        if (isAwbProductModeEnabled()) await enterAccount?.();
        broadcast(snap);
        return snap;
      } catch (e) {
        if (e instanceof InvalidAwbControlPlaneUrlError) {
          throwIpcError('INVALID_PARAMS', e.message);
        }
        if (e instanceof AwbHttpError) {
          throwIpcError('LOGIN_FAILED', `${e.message}${e.code ? ` (${e.code})` : ''}`);
        }
        throwIpcError('LOGIN_FAILED', e instanceof Error ? e.message : String(e));
      } finally {
        loginPending = false;
      }
    },
  );

  ipcMain.handle('awb:logout', async (event) => {
    assertTrustedAppRendererEvent(event);
    return logout();
  });

  ipcMain.handle('awb:test-connection', async (event) => {
    assertTrustedAppRendererEvent(event);
    const credentials = readAwbSessionCredentials();
    if (!credentials) {
      throwIpcError('INVALID_PARAMS', 'AWB session not configured');
    }
    try {
      const client = createAwbNodeClient();
      await client.health();
      const who = await client.whoami();
      const snap = markAwbOk();
      broadcast(snap);
      return { ok: true as const, whoami: who, snapshot: snap };
    } catch (e) {
      const msg =
        e instanceof AwbHttpError
          ? `${e.message}${e.code ? ` (${e.code})` : ''}`
          : e instanceof Error
            ? e.message
            : String(e);
      const snap = markAwbError(msg);
      broadcast(snap);
      return { ok: false as const, error: msg, snapshot: snap };
    }
  });

  /** Narrow renderer RPC surface. Main-only callers use AwbHttpClient directly. */
  ipcMain.handle('awb:rpc', async (event, methodRaw: unknown, paramsRaw: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof methodRaw !== 'string' || !methodRaw.trim()) {
      throwIpcError('INVALID_PARAMS', 'method required');
    }
    const credentials = readAwbSessionCredentials();
    if (!credentials) throwIpcError('INVALID_PARAMS', 'AWB session not configured');
    const params =
      paramsRaw && typeof paramsRaw === 'object' ? (paramsRaw as Record<string, unknown>) : {};
    const scope = getActiveAppSession().generation;
    const method = methodRaw.trim();
    const allowedMethods = new Set([
      'agent_capabilities',
      'issue_get',
      'model_list',
      'personal_usage_history',
      'personal_usage_task_ranking',
      'personal_usage_task_totals',
      'node_usage',
      'quota_status',
      'claude_subscription_usage',
      'codex_subscription_usage',
      'workspace_list',
      'workspace_create',
      'ssh_host_list',
      'ssh_host_add',
      'ssh_host_update',
      'ssh_host_remove',
      'ssh_host_test',
      'ssh_host_secret',
      'ssh_target_get',
      'ssh_target_set',
      'ssh_project_add',
      'ssh_project_remove',
      'ssh_fs_stat',
      'ssh_fs_list',
      // Codex 智能调配:读写 operator 自己的开关。目录内容由 Server 按平台模型分组
      // 白名单生成,客户端传不了模型清单 —— 这里只暴露一个布尔开关。
      'subagent_settings_get',
      'subagent_settings_set',
    ]);
    if (!allowedMethods.has(method)) {
      throwIpcError('INVALID_PARAMS', `AWB RPC method is not exposed to renderer: ${method}`);
    }
    if (method === 'personal_usage_task_totals') {
      const ids = params.session_ids;
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100 ||
          ids.some(id => typeof id !== 'string' || !/^\S{1,64}$/.test(id))) {
        throwIpcError('INVALID_PARAMS', 'invalid session_ids');
      }
      const bindings = await readAwbSessionIdBindings([...new Set<string>(ids)]);
      const boundIds = [...new Set(bindings.values())];
      if (scope !== getActiveAppSession().generation || !readAwbSessionCredentials()) {
        throwIpcError('INTERNAL', 'Kwork 账号已切换，请重试');
      }
      const { totals, errors } = boundIds.length
        ? await getPersonalUsageTaskTotals(boundIds, params.start_date, params.end_date)
        : { totals: {}, errors: [] };
      if (scope !== getActiveAppSession().generation || !readAwbSessionCredentials()) {
        throwIpcError('INTERNAL', 'Kwork 账号已切换，请重试');
      }
      return { result: {
        totals: Object.fromEntries([...bindings].flatMap(([desktopId, boundId]) =>
          Object.hasOwn(totals, boundId) ? [[desktopId, totals[boundId]]] : [])),
        errors,
      } };
    }
    try {
      const client = createAwbNodeClient();
      const result = method === 'personal_usage_history'
        ? await getPersonalUsageHistory(Number(params.days))
        : method === 'personal_usage_task_ranking'
          ? await getPersonalUsageTaskRanking(params.start_date, params.end_date)
        : method === 'node_usage' ? await getNodeUsage(params)
        : await client.rpc(method, params);
      if (scope !== getActiveAppSession().generation || !readAwbSessionCredentials()) {
        throw new AwbHttpError('Kwork 账号已切换，请重试', 'account_changed');
      }
      markAwbOk();
      if (method === 'workspace_create') broadcast(readAwbPublic());
      // 渲染进程开机就会拉一次目录 —— 顺手记下来,让 main 侧的 createOpts 对账
      // 在第一次发送之前就有目录可查(见 modelCatalogSnapshot)。按 agent 分 key:
      // 从这次请求的 params 取,取不到(如 model_list 目前不带 agent)时让
      // recordAwbModelCatalog 的默认值兜底,不要在这里再猜一次。
      if (method === 'model_list' || method === 'agent_capabilities') {
        const agentParam = params.agent;
        const agent: AgentKind | undefined =
          agentParam === 'codex' || agentParam === 'claude-code' || agentParam === 'pi'
            ? agentParam
            : undefined;
        recordAwbModelCatalog(result, agent);
        // 目录是「哪些模型还在」的唯一事实源 —— 本地存过的模型一旦离开目录,顺手
        // 降级(子agent 覆盖 / 定时任务)。目录快照刚写入,纯函数才有得比。失败不影响
        // 这次目录返回:降级是尽力而为的清理,不是这次 RPC 的一部分。
        //
        // 未带 agent 的请求(`model_list` 就不带)与 `recordAwbModelCatalog` 同口径地
        // 归到 claude-code —— 开机第一次拉目录走的就是这条路,漏了它等于主路径不生效。
        const reconcileAgent = agent ?? 'claude-code';
        if (reconcileAgent !== 'pi') {
          void applyModelChoiceReconcile(reconcileAgent).catch((err) => {
            console.warn('[awb] model choice reconcile failed', err);
          });
        }
      }
      return { result };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (scope === getActiveAppSession().generation && readAwbSessionCredentials()) markAwbError(msg);
      if (e instanceof AwbHttpError) {
        if (method === 'ssh_host_test' && e.code === 'host_key_unverified') {
          throwIpcError('SSH_HOST_KEY_UNVERIFIED', e.message);
        }
        throwIpcError('INTERNAL', `${e.message} [${e.code}]`);
      }
      throwIpcError('INTERNAL', msg);
    }
  });

  ipcMain.handle('awb:workspace-ensure', async (event, nameRaw: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof nameRaw !== 'string' || !nameRaw.trim()) {
      throwIpcError('INVALID_PARAMS', 'workspace name required');
    }
    try {
      return await awbEnsureWorkspace(nameRaw.trim());
    } catch (e) {
      throwIpcError('INTERNAL', e instanceof Error ? e.message : String(e));
    }
  });

  /** Kwork 额度横幅「取消自动继续」/「立即继续」:清掉本会话排着的自动续跑。 */
  ipcMain.handle('awb:quota-auto-resume-cancel', async (event, sessionId: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof sessionId !== 'string' || !sessionId) {
      throwIpcError('INVALID_PARAMS', 'sessionId required');
    }
    await cancelQuotaAutoResume(sessionId);
  });

  /**
   * 永久删除一个 AWB 工作区（Server 上的文件和会话记录一并消失）。
   *
   * 不进 `awb:rpc` allowlist：破坏性方法只走这条专用通道，参数在 main 侧收敛为
   * `name` + `confirm_name`（Server 再校验一次全等）。
   */
  ipcMain.handle('awb:workspace-delete', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const body = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const confirmName = typeof body.confirmName === 'string' ? body.confirmName.trim() : '';
    if (!name) throwIpcError('INVALID_PARAMS', 'workspace name required');
    if (confirmName !== name) {
      throwIpcError('INVALID_PARAMS', 'confirmName must match workspace name');
    }
    if (!readAwbSessionCredentials()) {
      throwIpcError('PRECONDITION_FAILED', 'AWB session not configured');
    }
    try {
      const client = createAwbNodeClient();
      const result = await client.rpc<{ id?: string; name?: string; deleted?: boolean }>(
        'workspace_delete',
        { name, confirm_name: confirmName },
      );
      markAwbOk();
      broadcastAwbWorkspaceChanged();
      return { deleted: true as const, name: result?.name ?? name };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // Server 上已经不存在(被别的端 / 接口删了):对调用方而言目标状态已达成,
      // 按已删除处理——否则本地残留的会话行永远等不到下面的软删,侧栏留着
      // 一个删不掉的僵尸项目。仍然保留 markAwbError,不吞真实的连接失败。
      if (e instanceof AwbHttpError && e.code === 'not_found') {
        markAwbOk();
        broadcastAwbWorkspaceChanged();
        return { deleted: true as const, name };
      }
      markAwbError(msg);
      if (e instanceof AwbHttpError) {
        throwIpcError('INTERNAL', `${e.message} [${e.code}]`);
      }
      throwIpcError('INTERNAL', msg);
    }
  });

  /**
   * Import a local folder tree into a new AWB workspace (content at workspace root).
   * Progress events: `awb:import-local-folder-progress` on the calling webContents.
   */
  ipcMain.handle('awb:import-local-folder', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const body = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const localPath = typeof body.localPath === 'string' ? body.localPath : '';
    if (!localPath.trim()) {
      throwIpcError('INVALID_PARAMS', 'localPath required');
    }
    if (!readAwbSessionCredentials()) {
      throwIpcError('PRECONDITION_FAILED', 'AWB session not configured');
    }
    try {
      const result = await importLocalFolderAsWorkspace(
        {
          localPath,
          importId: typeof body.importId === 'string' ? body.importId : undefined,
          preferredName: typeof body.preferredName === 'string' ? body.preferredName : undefined,
        },
        event.sender,
      );
      markAwbOk();
      return result;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const code =
        e &&
        typeof e === 'object' &&
        'code' in e &&
        typeof (e as { code?: unknown }).code === 'string'
          ? String((e as { code: string }).code)
          : 'INTERNAL';
      // Oversize input is a user-side rejection, not a Server fault — don't let
      // it flip the AWB connection indicator to error.
      if (code === 'FS_TOO_LARGE') throwIpcError('INVALID_PARAMS', msg);
      markAwbError(msg);
      if (code === 'NOT_FOUND' || code === 'INVALID_PARAMS' || code === 'PRECONDITION_FAILED') {
        throwIpcError(code as 'NOT_FOUND' | 'INVALID_PARAMS' | 'PRECONDITION_FAILED', msg);
      }
      throwIpcError('INTERNAL', msg);
    }
  });

  function requirePluginAgent(raw: unknown): 'claude-code' | 'codex' {
    if (raw === 'claude-code' || raw === 'codex') return raw;
    throwIpcError('INVALID_PARAMS', 'agent must be claude-code or codex');
  }

  /** marketplace 是可选的消歧字段：同名插件可能来自不同 marketplace，旧调用方
   *  不传就交给服务端按列表顺序取第一个匹配。 */
  function readPluginMarketplace(raw: unknown): string | undefined {
    return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  }

  ipcMain.handle('awb:plugin-list', async (event, agentRaw: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (!readAwbSessionCredentials()) throwIpcError('PRECONDITION_FAILED', 'AWB session not configured');
    return awbListPlugins(requirePluginAgent(agentRaw));
  });

  ipcMain.handle('awb:plugin-import', async (event, raw?: { mode?: unknown; agent?: unknown }) => {
    assertTrustedAppRendererEvent(event);
    if (!readAwbSessionCredentials()) throwIpcError('PRECONDITION_FAILED', 'AWB session not configured');
    const agent = requirePluginAgent(raw?.agent);
    const win = BrowserWindow.fromWebContents(event.sender);
    const engineLabel = agent === 'codex' ? 'Codex' : 'Claude';
    const pickFolder = raw && typeof raw === 'object' && raw.mode === 'folder';
    const dialogOpts: Electron.OpenDialogOptions = pickFolder
      ? {
          title: `选择 ${engineLabel} 插件文件夹`,
          properties: ['openDirectory'],
        }
      : {
          title: `选择 ${engineLabel} 插件压缩包`,
          properties: ['openFile'],
          filters: [{ name: 'Plugin zip', extensions: ['zip'] }],
        };
    const picked = await showOpenDialog(win, dialogOpts);
    if (picked.canceled || !picked.filePaths[0]) {
      return { canceled: true };
    }
    const selected = picked.filePaths[0];
    const st = await fs.promises.stat(selected);
    let zipBytes: Buffer;
    if (st.isDirectory()) {
      const root = await findPluginPackageRoot(selected);
      await validatePluginDirectory(root, agent);
      zipBytes = await zipDirectoryContents(root);
    } else {
      zipBytes = await fs.promises.readFile(selected);
      await validatePluginZip(zipBytes, agent);
    }
    try {
      return { canceled: false, ...(await awbInstallPluginPackage({ agent, zipBytes })) };
    } catch (err) {
      if ((err as { code?: unknown })?.code !== 'package_exists') throw err;
    }
    const manifest = await validatePluginZip(zipBytes, agent).catch(() => null);
    const opts: Electron.MessageBoxOptions = {
      type: 'question',
      buttons: ['覆盖', '取消'],
      defaultId: 1,
      cancelId: 1,
      message: `个人目录里已有同名插件${manifest ? `「${manifest.name}」` : ''}，覆盖吗？`,
      detail: '覆盖后原来的内容会被替换。',
    };
    const answer = await (win ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts));
    if (answer.response !== 0) return { canceled: true };
    return { canceled: false, ...(await awbInstallPluginPackage({ agent, zipBytes, overwrite: true })) };
  });

  function readPackageKind(raw: unknown): 'skill' | 'plugin' {
    if (raw === 'skill' || raw === 'plugin') return raw;
    throwIpcError('INVALID_PARAMS', 'kind must be skill or plugin');
  }

  ipcMain.handle('awb:package-local-list', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const params = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const kind = readPackageKind(params.kind);
    return listLocalPackages(kind, kind === 'plugin' ? requirePluginAgent(params.agent) : undefined);
  });

  ipcMain.handle('awb:package-add', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (!readAwbSessionCredentials()) throwIpcError('PRECONDITION_FAILED', 'AWB session not configured');
    const params = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const kind = readPackageKind(params.kind);
    const source = params.source;
    if (source !== 'manual' && source !== 'url' && source !== 'local') {
      throwIpcError('INVALID_PARAMS', 'source must be manual, url or local');
    }
    const text = (v: unknown) => (typeof v === 'string' ? v : undefined);
    const req: AddPackageRequest = {
      kind,
      source,
      ...(kind === 'plugin' ? { agent: requirePluginAgent(params.agent) } : {}),
      url: text(params.url),
      path: text(params.path),
      name: text(params.name),
      description: text(params.description),
      content: text(params.content),
      overwrite: params.overwrite === true,
    };
    return addPackage(req);
  });

  ipcMain.handle(
    'awb:plugin-uninstall',
    async (event, nameRaw: unknown, agentRaw: unknown, marketplaceRaw: unknown) => {
      assertTrustedAppRendererEvent(event);
      if (!readAwbSessionCredentials()) throwIpcError('PRECONDITION_FAILED', 'AWB session not configured');
      const name = typeof nameRaw === 'string' ? nameRaw.trim() : '';
      if (!name) throwIpcError('INVALID_PARAMS', 'name required');
      return awbUninstallPlugin(name, requirePluginAgent(agentRaw), readPluginMarketplace(marketplaceRaw));
    },
  );

  ipcMain.handle('awb:plugin-set-enabled', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (!readAwbSessionCredentials()) throwIpcError('PRECONDITION_FAILED', 'AWB session not configured');
    const params = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const name = typeof params.name === 'string' ? params.name.trim() : '';
    if (!name) throwIpcError('INVALID_PARAMS', 'name required');
    return awbSetPluginEnabled(
      name,
      Boolean(params.enabled),
      requirePluginAgent(params.agent),
      readPluginMarketplace(params.marketplace),
    );
  });
}

/** For main-process callers (session host) without IPC. */
export function getAwbHttpClientOrNull(): AwbHttpClient | null {
  const p = readAwbSessionCredentials();
  if (!p) return null;
  return createAwbNodeClient();
}
