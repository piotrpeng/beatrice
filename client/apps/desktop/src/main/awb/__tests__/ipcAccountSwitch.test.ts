// AWB 登录、登出、过期以及换号时的在途请求边界。
import { beforeEach, describe, expect, it, vi } from 'vitest';

const H = vi.hoisted(() => {
  class FakeAwbHttpError extends Error {
    code?: string;
  }
  class FakeInvalidAwbControlPlaneUrlError extends Error {}
  const ipcMainHandlers = new Map<string, (e: unknown, ...args: unknown[]) => unknown>();
  return {
    FakeAwbHttpError,
    FakeInvalidAwbControlPlaneUrlError,
    ipcMainHandlers,
    // 持久化状态的受控替身;每个用例自己摆当前值。
    credentialsChanged: null as (() => void) | null,
    snapshots: [] as unknown[],
    storedPrevious: null as {
      user?: string;
      operator: string;
      controlPlaneUrl?: string;
      nodeAccessToken?: string;
      nodeId?: string;
    } | null,
    generation: 1,
    boundaryPending: false,
    sessionMode: 'local' as 'local' | 'signed-out',
    invalidateSession: vi.fn<(reason: string) => Promise<void>>(async () => {}),
    storedLastControlPlaneUrl: null as string | null,
    loginAwb: vi.fn(),
    personalUsage: vi.fn(),
    personalTaskTotal: vi.fn(),
    readUsageBinding: vi.fn(),
    nodeUsage: vi.fn(),
    nodeRpc: vi.fn(),
    logoutAwbSession: vi.fn(async (_credentials?: unknown) => {}),
    bumpAwbCredentialsGeneration: vi.fn(),
    saveAwbSessionCredentials: vi.fn(),
    clearAwbSessionCredentials: vi.fn(),
    recordAwbModelCatalog: vi.fn(),
    resetAwbModelCatalogSnapshot: vi.fn(),
    clearAwbScanResultCache: vi.fn(),
    disposeRemoteTerminalSessions: vi.fn(),
    clearAwbSessionMap: vi.fn(async () => {}),
    awbWatchStopAll: vi.fn(),
  };
});

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (_channel: string, snapshot: unknown) => H.snapshots.push(snapshot) } }] },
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
  createAwbNodeClient: vi.fn(() => ({ rpc: H.nodeRpc })),
  getPersonalUsageHistory: (days: number) => H.personalUsage(days),
  getPersonalUsageTaskTotals: (...args: unknown[]) => H.personalTaskTotal(...args),
  getNodeUsage: (params: Record<string, unknown>) => H.nodeUsage(params),
  loginAwb: (...args: unknown[]) => H.loginAwb(...args),
  logoutAwbSession: (credentials: unknown) => H.logoutAwbSession(credentials),
}));

vi.mock('../controlPlaneUrl.js', () => ({
  InvalidAwbControlPlaneUrlError: H.FakeInvalidAwbControlPlaneUrlError,
  normalizeAwbControlPlaneUrl: (raw: unknown) => {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new H.FakeInvalidAwbControlPlaneUrlError('invalid url');
    }
    return raw.trim().replace(/\/+$/, '');
  },
}));

vi.mock('../sessionBridge.js', () => ({ awbEnsureWorkspace: vi.fn() }));

vi.mock('../store.js', () => ({
  bumpAwbCredentialsGeneration: () => H.bumpAwbCredentialsGeneration(),
  clearAwbSessionCredentials: (...args: unknown[]) =>
    H.clearAwbSessionCredentials(...args) ?? {
      configured: false,
      operator: null,
      controlPlaneUrl: H.storedLastControlPlaneUrl ?? '',
    },
  onAwbSessionCredentialsChanged: (cb: () => void) => { H.credentialsChanged = cb; return () => {}; },
  markAwbError: vi.fn(),
  markAwbOk: vi.fn(),
  readAwbSessionCredentials: () => H.storedPrevious,
  readAwbPublic: () => ({ configured: !!H.storedPrevious, operator: H.storedPrevious?.operator ?? null, nodeId: H.storedPrevious?.nodeId ?? null }),
  readAwbState: () => ({ lastControlPlaneUrl: H.storedLastControlPlaneUrl }),
  resolveAwbControlPlaneUrl: (
    credentials: { controlPlaneUrl?: string } | null | undefined,
    last: string | null,
  ) => credentials?.controlPlaneUrl ?? last ?? 'http://baked.example.test',
  saveAwbSessionCredentials: (c: { operator: string; controlPlaneUrl?: string }) => {
    H.saveAwbSessionCredentials(c);
    // 落到受控替身里,好让「DbClient 就绪后补跑清理」这类跨调用读 readAwbSessionCredentials()
    // 的逻辑,在测试里看到的是登录之后真实生效的身份,不是登录之前那个 stale 值。
    H.storedPrevious = { operator: c.operator, controlPlaneUrl: c.controlPlaneUrl };
    return { configured: true, operator: c.operator, controlPlaneUrl: c.controlPlaneUrl ?? '' };
  },
}));

vi.mock('../importLocalFolder.js', () => ({ importLocalFolderAsWorkspace: vi.fn() }));

vi.mock('../modelCatalogSnapshot.js', () => ({
  recordAwbModelCatalog: (...args: unknown[]) => H.recordAwbModelCatalog(...args),
  resetAwbModelCatalogSnapshot: () => H.resetAwbModelCatalogSnapshot(),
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
  clearAwbScanResultCache: () => H.clearAwbScanResultCache(),
}));

vi.mock('../../maker-ipc/terminal-handlers.js', () => ({
  disposeRemoteTerminalSessions: () => H.disposeRemoteTerminalSessions(),
}));

vi.mock('../chatTransport.js', () => ({
  clearAwbSessionMap: () => H.clearAwbSessionMap(),
  readAwbSessionIdBindings: (ids: string[]) => H.readUsageBinding(ids),
}));

vi.mock('../../file-browser/awb-watch.js', () => ({
  awbWebSocketWatchRegistry: { stopAll: () => H.awbWatchStopAll() },
}));

vi.mock('../../authManager.js', () => ({
  invalidateSession: (reason: string) => H.invalidateSession(reason),
}));

vi.mock('../../appSessionState.js', () => ({
  getActiveAppSession: () => ({ mode: H.sessionMode, generation: H.generation }),
  isAppSessionBoundaryPending: () => H.boundaryPending,
}));

import { ipcMain } from 'electron';
import {
  expireAwbSession,
  registerAwbIpc,
} from '../ipc.js';

function getHandler(channel: string) {
  const handlers = (ipcMain as unknown as { __handlers: Map<string, (...a: unknown[]) => unknown> })
    .__handlers;
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`handler not registered: ${channel}`);
  return handler as (event: unknown, ...args: unknown[]) => Promise<unknown>;
}

// registerAwbIpc() 内部有「只注册一次」的模块级 guard(重复调用会被 ipcMain 拒绝),
// 所以只在这里调一次,把 handler 常驻在 ipcMainHandlers 里;每个用例只重置
// 受控状态变量和调用计数(vi.clearAllMocks 只清 mock.calls,不动 vi.fn(impl) 的
// 初始实现)。
registerAwbIpc();

beforeEach(() => {
  vi.clearAllMocks();
  H.storedPrevious = null;
  H.storedLastControlPlaneUrl = null;
  H.sessionMode = 'local';
  H.generation = 1;
  H.boundaryPending = false;
  H.snapshots.length = 0;
});

describe('迁移换票的节点身份通知', () => {
  it('自动换票保存了新节点后立即广播，额度不等轮询才发现迁移', () => {
    H.storedPrevious = { operator: 'marcus', nodeId: 'codex-node' };
    H.credentialsChanged!();
    expect(H.snapshots).toEqual([{ configured: true, operator: 'marcus', nodeId: 'codex-node' }]);
  });
});

describe('expireAwbSession（登录态被 Server 作废的统一入口）', () => {
  it('在用中：清本地登录态并记原因，经 invalidateSession 回登录页', async () => {
    H.storedPrevious = { operator: 'alice', nodeAccessToken: 'dead' };
    await expireAwbSession('account-unavailable', 'dead');
    expect(H.invalidateSession).toHaveBeenCalledWith('account-unavailable');
    expect(H.clearAwbSessionCredentials).toHaveBeenCalledWith('account-unavailable');
    expect(H.disposeRemoteTerminalSessions).toHaveBeenCalledTimes(1);
    expect(H.awbWatchStopAll).toHaveBeenCalledTimes(1);
  });

  it('本地票已换成别的（期间重新登录过）→ 什么都不动', async () => {
    H.storedPrevious = { operator: 'alice', nodeAccessToken: 'new-login' };
    await expireAwbSession('session-revoked', 'dead');
    expect(H.invalidateSession).not.toHaveBeenCalled();
    expect(H.clearAwbSessionCredentials).not.toHaveBeenCalled();
  });

  it('已在登录页（signed-out）→ 只清凭证记原因，不再弹会话过期', async () => {
    H.sessionMode = 'signed-out';
    H.storedPrevious = { operator: 'alice', nodeAccessToken: 'dead' };
    await expireAwbSession('session-revoked', 'dead');
    expect(H.invalidateSession).not.toHaveBeenCalled();
    expect(H.clearAwbSessionCredentials).toHaveBeenCalledWith('session-revoked');
  });
});

describe('awb:logout 用户自己登出', () => {
  it('先清本地再通知服务端，且不记被作废原因', async () => {
    H.storedPrevious = { operator: 'alice', nodeAccessToken: 'tok' };
    await getHandler('awb:logout')({});
    expect(H.clearAwbSessionCredentials).toHaveBeenCalledWith(null);
    expect(H.logoutAwbSession).toHaveBeenCalledWith(H.storedPrevious);
    expect(H.clearAwbSessionCredentials.mock.invocationCallOrder[0]).toBeLessThan(
      H.logoutAwbSession.mock.invocationCallOrder[0],
    );
  });
});

const NEW_CREDENTIALS_BASE = {
  user: 'u1',
  displayName: 'display',
  nodeId: 'node-1',
  nodeUrl: 'http://node.example',
  nodeAccessToken: 'tok',
  nodeExpiresAt: Date.now() + 900_000,
};

describe('awb:logout', () => {
  it('总是关远端终端 + 作废模型目录快照', async () => {
    H.storedPrevious = { operator: 'alice', controlPlaneUrl: 'http://cp.example' };
    const handler = getHandler('awb:logout');
    await handler({});
    expect(H.disposeRemoteTerminalSessions).toHaveBeenCalledTimes(1);
    expect(H.resetAwbModelCatalogSnapshot).toHaveBeenCalledTimes(1);
  });

  it('未登录时登出也照样关一次(幂等,不因为没有 previous 就跳过)', async () => {
    H.storedPrevious = null;
    const handler = getHandler('awb:logout');
    await handler({});
    expect(H.disposeRemoteTerminalSessions).toHaveBeenCalledTimes(1);
  });
});

describe('awb:login 换身份 vs 同身份', () => {
  beforeEach(() => { H.sessionMode = 'signed-out'; });
  it('旧账号存在且身份(operator)变了 → 关远端终端', async () => {
    H.storedPrevious = { operator: 'alice', controlPlaneUrl: 'http://cp.example' };
    H.loginAwb.mockResolvedValue({
      ...NEW_CREDENTIALS_BASE,
      operator: 'bob',
      controlPlaneUrl: 'http://cp.example',
    });
    const handler = getHandler('awb:login');
    await handler({}, 'bob', 'pw', 'http://cp.example');
    expect(H.disposeRemoteTerminalSessions).toHaveBeenCalledTimes(1);
  });

  it('旧账号存在且身份(controlPlaneUrl)变了 → 关远端终端', async () => {
    H.storedPrevious = { operator: 'alice', controlPlaneUrl: 'http://cp-old.example' };
    H.loginAwb.mockResolvedValue({
      ...NEW_CREDENTIALS_BASE,
      operator: 'alice',
      controlPlaneUrl: 'http://cp-new.example',
    });
    const handler = getHandler('awb:login');
    await handler({}, 'alice', 'pw', 'http://cp-new.example');
    expect(H.disposeRemoteTerminalSessions).toHaveBeenCalledTimes(1);
  });

  it('掉线用新密码重登同一账号同一地址 → 不关远端终端', async () => {
    H.storedPrevious = { user: NEW_CREDENTIALS_BASE.user, operator: 'alice', controlPlaneUrl: 'http://cp.example' };
    H.loginAwb.mockResolvedValue({
      ...NEW_CREDENTIALS_BASE,
      operator: 'alice',
      controlPlaneUrl: 'http://cp.example',
    });
    const handler = getHandler('awb:login');
    await handler({}, 'alice', 'new-pw', 'http://cp.example');
    expect(H.disposeRemoteTerminalSessions).not.toHaveBeenCalled();
  });

  it('旧凭证为空(首次登录 / 登出后干净登录) → 不关(登出那一步已经关过)', async () => {
    H.storedPrevious = null;
    H.loginAwb.mockResolvedValue({
      ...NEW_CREDENTIALS_BASE,
      operator: 'alice',
      controlPlaneUrl: 'http://cp.example',
    });
    const handler = getHandler('awb:login');
    await handler({}, 'alice', 'pw', 'http://cp.example');
    expect(H.disposeRemoteTerminalSessions).not.toHaveBeenCalled();
  });

  it('登录成功总是作废模型目录快照,不看身份是否变化', async () => {
    H.storedPrevious = { operator: 'alice', controlPlaneUrl: 'http://cp.example' };
    H.loginAwb.mockResolvedValue({
      ...NEW_CREDENTIALS_BASE,
      operator: 'alice',
      controlPlaneUrl: 'http://cp.example',
    });
    const handler = getHandler('awb:login');
    await handler({}, 'alice', 'pw', 'http://cp.example');
    expect(H.resetAwbModelCatalogSnapshot).toHaveBeenCalledTimes(1);
  });
});

it('waits for the current desktop account to sign out before starting another login', async () => {
  const handler = getHandler('awb:login');
  const login = () => handler({}, 'bob', 'pw', 'http://cp.example');
  await expect(login()).rejects.toThrow('请先退出当前账号');
  H.sessionMode = 'signed-out';
  H.boundaryPending = true;
  await expect(login()).rejects.toThrow('请先退出当前账号');
  expect(H.loginAwb).not.toHaveBeenCalled();
});

it('never publishes a login that completed after another account entered the app', async () => {
  H.sessionMode = 'signed-out';
  let finish!: (value: unknown) => void;
  H.loginAwb.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const login = getHandler('awb:login')({}, 'bob', 'pw', 'http://cp.example');
  H.sessionMode = 'local';
  finish({ ...NEW_CREDENTIALS_BASE, operator: 'bob', controlPlaneUrl: 'http://cp.example' });
  await expect(login).rejects.toThrow('请先退出当前账号');
  expect(H.saveAwbSessionCredentials).not.toHaveBeenCalled();
});

it('drops a project list from the previous desktop account', async () => {
  H.storedPrevious = { operator: 'alice', nodeAccessToken: 'old-token' };
  let finish!: (value: unknown) => void;
  H.nodeRpc.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const request = getHandler('awb:rpc')({}, 'workspace_list', {});
  H.generation += 2;
  H.storedPrevious = { operator: 'bob', nodeAccessToken: 'new-token' };
  finish({ workspaces: [{ name: 'alice-private' }] });
  await expect(request).rejects.toThrow('Kwork 账号已切换');
});

it('routes personal history through the control plane rather than the current node RPC', async () => {
  H.storedPrevious = { operator: 'alice', nodeAccessToken: 'token' };
  H.personalUsage.mockResolvedValueOnce({ errors: [], daily_by_engine_model: [] });
  const result = await getHandler('awb:rpc')({}, 'personal_usage_history', { days: 280 });
  expect(result).toEqual({ result: { errors: [], daily_by_engine_model: [] } });
  expect(H.personalUsage).toHaveBeenCalledWith(280);
  expect(H.nodeRpc).not.toHaveBeenCalled();
});

it('looks up a task total by the desktop session’s existing server binding', async () => {
  H.storedPrevious = { operator: 'alice', nodeAccessToken: 'token' };
  H.readUsageBinding.mockResolvedValueOnce(new Map([['desktop-a', 'sess_bound']]));
  H.personalTaskTotal.mockResolvedValueOnce({ totals: { sess_bound: 953_700_000 }, errors: [] });
  const result = await getHandler('awb:rpc')({}, 'personal_usage_task_totals', {
    session_ids: ['desktop-a', 'desktop-b'], start_date: '2026-11-01', end_date: '2026-11-17',
  });
  expect(H.readUsageBinding).toHaveBeenCalledWith(['desktop-a', 'desktop-b']);
  expect(H.personalTaskTotal).toHaveBeenCalledWith(['sess_bound'], '2026-11-01', '2026-11-17');
  expect(result).toEqual({ result: { totals: { 'desktop-a': 953_700_000 }, errors: [] } });
});

it('reads the signed-in account’s personal quota from its current node', async () => {
  H.storedPrevious = { operator: 'alice', nodeAccessToken: 'token' };
  const status = { limit: 1000, used: 278, resetsAt: 1_800_000_100, exceeded: false };
  H.nodeRpc.mockResolvedValueOnce(status);
  await expect(getHandler('awb:rpc')({}, 'quota_status', {})).resolves.toEqual({ result: status });
  expect(H.nodeRpc).toHaveBeenCalledWith('quota_status', {});
});


it('routes node leader requests to the control plane instead of the node RPC', async () => {
  H.storedPrevious = { operator: 'alice', nodeAccessToken: 'token' };
  H.nodeUsage.mockResolvedValueOnce({ allowed: true });
  const result = await getHandler('awb:rpc')({}, 'node_usage', { view: 'access' });
  expect(H.nodeUsage).toHaveBeenCalledWith({ view: 'access' });
  expect(result).toEqual({ result: { allowed: true } });
});


describe('空白项目的 renderer RPC', () => {
  it('已登录时创建工作区并通知所有窗口刷新，结果原样返回', async () => {
    H.storedPrevious = { operator: 'alice' };
    const workspace = { id: 'ws_blank', name: 'acc-blank', path: '/workspaces/acc-blank' };
    H.nodeRpc.mockResolvedValueOnce(workspace);
    await expect(getHandler('awb:rpc')({}, 'workspace_create', { name: 'acc-blank' }))
      .resolves.toEqual({ result: workspace });
    expect(H.nodeRpc).toHaveBeenCalledWith('workspace_create', { name: 'acc-blank' });
    expect(H.snapshots).toEqual([{ configured: true, operator: 'alice', nodeId: null }]);
  });

  it('未登录不创建；Server 拒绝重名时不广播成功', async () => {
    await expect(getHandler('awb:rpc')({}, 'workspace_create', { name: 'acc-blank' }))
      .rejects.toThrow('AWB session not configured');
    expect(H.nodeRpc).not.toHaveBeenCalled();
    H.storedPrevious = { operator: 'alice' };
    H.nodeRpc.mockRejectedValueOnce(new Error('workspace already exists: acc-blank'));
    await expect(getHandler('awb:rpc')({}, 'workspace_create', { name: 'acc-blank' }))
      .rejects.toThrow('workspace already exists');
    expect(H.snapshots).toEqual([]);
  });
});
