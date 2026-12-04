/**
 * `awb:workspace-delete` 对「Server 上已经不存在」的处理。
 *
 * 问题:工作区被别的端/接口删过之后,本地侧栏仍有残留会话(zombie project)。
 * 用户再次右键「删除项目」时,Server 对已不存在的工作区返回 404 `not_found`,
 * 旧实现无条件当失败抛出——本地软删那一步永远走不到,侧栏项目删不掉。
 *
 * 修复:`not_found` 视为「目标状态已达成」,当作删除成功处理(仍然广播
 * awb:changed,让侧栏与 useKnownAwbProjects 一致地刷新;调用方
 * awbProjectDelete.ts 据此继续做本地会话软删)。
 *
 * mock 方式与同目录 ipcAccountSwitch.test.ts 一致:把 ipc.ts 依赖的每个模块
 * 换成受控 stub,通过 ipcMain.handle 捕获模式直接调 handler。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const H = vi.hoisted(() => {
  class FakeAwbHttpError extends Error {
    code: string;
    status: number;
    constructor(message: string, code = 'awb_error', status = 0) {
      super(message);
      this.code = code;
      this.status = status;
    }
  }
  class FakeInvalidAwbControlPlaneUrlError extends Error {}
  const ipcMainHandlers = new Map<string, (e: unknown, ...args: unknown[]) => unknown>();
  return {
    FakeAwbHttpError,
    FakeInvalidAwbControlPlaneUrlError,
    ipcMainHandlers,
    rpc: vi.fn(),
    markAwbOk: vi.fn(),
    markAwbError: vi.fn(),
    sentSnapshots: [] as unknown[],
  };
});

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: (_channel: string, snap: unknown) => H.sentSnapshots.push(snap),
        },
      },
    ],
  },
  dialog: {},
  ipcMain: {
    handle: vi.fn((channel: string, fn: (e: unknown, ...args: unknown[]) => unknown) => {
      H.ipcMainHandlers.set(channel, fn);
    }),
    __handlers: H.ipcMainHandlers,
  },
}));

vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
}));

vi.mock('../httpClient.js', () => ({
  AwbHttpClient: class {},
  AwbHttpError: H.FakeAwbHttpError,
}));

vi.mock('../controlPlane.js', () => ({
  createAwbNodeClient: vi.fn(() => ({ rpc: H.rpc })),
  loginAwb: vi.fn(),
  logoutAwbSession: vi.fn(async () => {}),
}));

vi.mock('../controlPlaneUrl.js', () => ({
  InvalidAwbControlPlaneUrlError: H.FakeInvalidAwbControlPlaneUrlError,
  normalizeAwbControlPlaneUrl: (raw: unknown) => String(raw),
}));

vi.mock('../sessionBridge.js', () => ({ awbEnsureWorkspace: vi.fn() }));

vi.mock('../store.js', () => ({
  bumpAwbCredentialsGeneration: vi.fn(),
  onAwbSessionCredentialsChanged: vi.fn(() => () => {}),
  clearAwbSessionCredentials: vi.fn(),
  markAwbError: (msg: string) => H.markAwbError(msg),
  markAwbOk: () => H.markAwbOk(),
  readAwbSessionCredentials: () => ({ operator: 'alice', controlPlaneUrl: 'http://cp.example' }),
  readAwbPublic: vi.fn(() => ({ configured: true })),
  readAwbState: () => ({ lastControlPlaneUrl: null }),
  resolveAwbControlPlaneUrl: () => 'http://cp.example',
  saveAwbSessionCredentials: vi.fn(),
}));

vi.mock('../importLocalFolder.js', () => ({ importLocalFolderAsWorkspace: vi.fn() }));
vi.mock('../modelCatalogSnapshot.js', () => ({
  recordAwbModelCatalog: vi.fn(),
  resetAwbModelCatalogSnapshot: vi.fn(),
}));
vi.mock('../applyModelChoiceReconcile.js', () => ({ applyModelChoiceReconcile: vi.fn(async () => {}) }));
vi.mock('../../skillhub/zipDirectory.js', () => ({
  findPluginPackageRoot: vi.fn(),
  zipDirectoryContents: vi.fn(),
}));
vi.mock('../../skillhub/validatePluginPackage.js', () => ({
  validatePluginDirectory: vi.fn(),
  validatePluginZip: vi.fn(),
}));
vi.mock('../fsBridge.js', () => ({
  awbInstallPluginPackage: vi.fn(),
  awbListPlugins: vi.fn(),
  awbSetPluginEnabled: vi.fn(),
  awbUninstallPlugin: vi.fn(),
  clearAwbScanResultCache: vi.fn(),
}));
vi.mock('../../maker-ipc/terminal-handlers.js', () => ({
  disposeRemoteTerminalSessions: vi.fn(),
}));
vi.mock('../../localDb/ipc/workspaceTerminalTabs.js', () => ({
  deleteRemoteWorkspaceTerminalTabs: vi.fn(async () => {}),
}));
vi.mock('../chatTransport.js', () => ({ clearAwbSessionMap: vi.fn(async () => {}) }));
vi.mock('../../file-browser/awb-watch.js', () => ({
  awbWebSocketWatchRegistry: { stopAll: vi.fn() },
}));
vi.mock('../../authManager.js', () => ({ clearAwbOperatorIdentity: vi.fn() }));

import { registerAwbIpc } from '../ipc.js';

function getHandler(channel: string) {
  const handler = H.ipcMainHandlers.get(channel);
  if (!handler) throw new Error(`handler not registered: ${channel}`);
  return handler as (event: unknown, ...args: unknown[]) => Promise<unknown>;
}

registerAwbIpc();

beforeEach(() => {
  vi.clearAllMocks();
  H.sentSnapshots.length = 0;
});

describe('awb:workspace-delete — Server 已不存在该工作区', () => {
  it('rpc 返回 404 not_found 时视为已删除,不抛错、照常广播', async () => {
    H.rpc.mockRejectedValueOnce(new H.FakeAwbHttpError('workspace not found', 'not_found', 404));
    const handler = getHandler('awb:workspace-delete');
    const result = await handler({}, { name: 'ghost', confirmName: 'ghost' });
    expect(result).toEqual({ deleted: true, name: 'ghost' });
    expect(H.markAwbOk).toHaveBeenCalledTimes(1);
    expect(H.markAwbError).not.toHaveBeenCalled();
    expect(H.sentSnapshots).toHaveLength(1);
  });

  it('其它错误(如权限拒绝)仍然抛出,不被当成已删除', async () => {
    H.rpc.mockRejectedValueOnce(
      new H.FakeAwbHttpError('workspace default cannot be deleted', 'forbidden', 403),
    );
    const handler = getHandler('awb:workspace-delete');
    await expect(handler({}, { name: 'default', confirmName: 'default' })).rejects.toMatchObject({
      code: 'INTERNAL',
    });
    expect(H.markAwbError).toHaveBeenCalledTimes(1);
    expect(H.sentSnapshots).toHaveLength(0);
  });

  it('正常删除成功路径不受影响', async () => {
    H.rpc.mockResolvedValueOnce({ id: 'ws_1', name: 'demo', deleted: true });
    const handler = getHandler('awb:workspace-delete');
    const result = await handler({}, { name: 'demo', confirmName: 'demo' });
    expect(result).toEqual({ deleted: true, name: 'demo' });
    expect(H.sentSnapshots).toHaveLength(1);
  });
});
