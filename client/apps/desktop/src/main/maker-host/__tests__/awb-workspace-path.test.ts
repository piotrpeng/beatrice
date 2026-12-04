/**
 * `resolveAwbWorkspacePath` —— 桌面口径工作目录 → Server 真实绝对路径的唯一正本
 * (awb-cc.ts 的 Claude 路径、awb-codex-transport.ts 的每一帧出站翻译都走它)。
 *
 * 这里**不 mock 它本身**:两个 codex 测试里它都是 mock,于是"`ssh://` 项目按需建
 * scratch 工作区""worktree 子路径拼在工作区根之后"这些真实行为一条都没被验过。
 * 只 mock 网络与 Electron 侧(RPC 客户端、凭证、workspace 创建),路径解析
 * (`parseAwbWorkdirParts` / `sshScratchWorkspaceName`) 一律用真实实现。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.fn();
const awbEnsureWorkspaceNamed = vi.fn(async (_name: string) => ({ name: 'ok' }));

let credentialsGeneration = 0;

vi.mock('../../awb/store.js', () => ({
  readAwbSessionCredentials: () => ({
    nodeUrl: 'http://node.example',
    nodeAccessToken: 'token-1',
    nodeId: 'node-1',
    operator: 'marcus',
  }),
  readAwbCredentialsGeneration: () => credentialsGeneration,
  bumpAwbCredentialsGeneration: () => {
    credentialsGeneration += 1;
    return credentialsGeneration;
  },
}));

vi.mock('../../awb/controlPlane.js', () => ({
  createAwbNodeClient: () => ({ rpc }),
}));

// fsBridge 只 mock 需要副作用的 awbEnsureWorkspaceNamed / awbListPlugins;
// 路径解析函数取 awbProfile 的真实实现(fsBridge 本身就是原样 re-export)。
vi.mock('../../awb/fsBridge.js', async () => {
  const profile = await vi.importActual<typeof import('../../../shared/awbProfile.js')>(
    '../../../shared/awbProfile.js',
  );
  return {
    parseAwbWorkdir: profile.parseAwbWorkdir,
    parseAwbWorkdirParts: profile.parseAwbWorkdirParts,
    awbEnsureWorkspaceNamed,
    awbListPlugins: vi.fn(async () => ({ plugins: [] })),
  };
});

vi.mock('../../awb/ccBridge.js', () => ({ openAwbCcManagerSession: vi.fn() }));
vi.mock('../../awb/modelCatalogSnapshot.js', () => ({ recordAwbModelCatalog: vi.fn() }));
vi.mock('../awb-cc-mcp-servers.js', () => ({ readAwbCcMcpServers: vi.fn(), writeAwbCcMcpServers: vi.fn() }));
vi.mock('../../mcp-integrations/desktopMcpProxy.js', () => ({
  setDesktopMcpProxySessionServers: vi.fn(),
  disposeDesktopMcpProxySession: vi.fn(),
  handleDesktopMcpProxy: vi.fn(),
  isDesktopMcpProxyEnabled: vi.fn(() => false),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

beforeEach(() => {
  rpc.mockReset();
  awbEnsureWorkspaceNamed.mockClear();
  credentialsGeneration = 0;
});

const { resolveAwbWorkspacePath } = await import('../awb-cc.js');

describe('resolveAwbWorkspacePath', () => {
  it('awb://<ws> → workspace_get 给出的真实路径 (尾部斜杠归一)', async () => {
    rpc.mockResolvedValueOnce({ path: '/data/operators/marcus/workspaces/myws/' });
    await expect(resolveAwbWorkspacePath('awb://myws')).resolves.toBe(
      '/data/operators/marcus/workspaces/myws',
    );
    expect(rpc).toHaveBeenCalledWith('workspace_get', { name: 'myws' });
    expect(awbEnsureWorkspaceNamed).not.toHaveBeenCalled();
  });

  it('awb://<ws>/<rel> 的 worktree 子路径拼在工作区根之后', async () => {
    rpc.mockResolvedValueOnce({ path: '/data/operators/marcus/workspaces/myws' });
    await expect(
      resolveAwbWorkspacePath('awb://myws/.cindy-worktrees/feature-x'),
    ).resolves.toBe('/data/operators/marcus/workspaces/myws/.cindy-worktrees/feature-x');
    // 工作区名只取第一段 —— 拿整条路径去查会 404。
    expect(rpc).toHaveBeenCalledWith('workspace_get', { name: 'myws' });
  });

  it('ssh://host/dir → 按需建 scratch 工作区, 再解析成它的真实路径', async () => {
    rpc.mockResolvedValueOnce({ path: '/data/operators/marcus/workspaces/ssh-box-srv-app' });
    await expect(resolveAwbWorkspacePath('ssh://box/srv/app')).resolves.toBe(
      '/data/operators/marcus/workspaces/ssh-box-srv-app',
    );
    // 只判 awb:// 会把 SSH 项目整类漏掉:工作区不会被建出来, cwd 落到一个不存在的目录。
    expect(awbEnsureWorkspaceNamed).toHaveBeenCalledWith('ssh-box-srv-app', {
      createIfMissing: true,
    });
    expect(rpc).toHaveBeenCalledWith('workspace_get', { name: 'ssh-box-srv-app' });
  });

  it('两台机器上的同名目录落进不同的 scratch 工作区', async () => {
    rpc.mockResolvedValue({ path: '/data/operators/marcus/workspaces/x' });
    await resolveAwbWorkspacePath('ssh://box-a/srv/app');
    await resolveAwbWorkspacePath('ssh://box-b/srv/app');
    expect(awbEnsureWorkspaceNamed.mock.calls.map((c) => c[0])).toEqual([
      'ssh-box-a-srv-app',
      'ssh-box-b-srv-app',
    ]);
  });

  it('缺省 workdir 落 default 工作区', async () => {
    rpc.mockResolvedValueOnce({ path: '/data/operators/marcus/workspaces/default' });
    await expect(resolveAwbWorkspacePath(undefined)).resolves.toBe(
      '/data/operators/marcus/workspaces/default',
    );
    expect(rpc).toHaveBeenCalledWith('workspace_get', { name: 'default' });
  });

  it('workspace_get 抛错时回落到 operator 默认工作区目录, 不抛给调用方', async () => {
    rpc.mockRejectedValue(new Error('node offline'));
    await expect(resolveAwbWorkspacePath('awb://myws/sub')).resolves.toBe(
      '/data/operators/awb/workspaces/myws/sub',
    );
  });

  // codex 是逐帧解析(出站帧里每个工作目录字段/键各一次), 不缓存就是每帧阻塞
  // 若干条 RPC。两种前缀各钉一条 —— `ssh://` 省下的不止 workspace_get, 还有
  // 建 scratch 工作区那一趟。
  it('同一个 awb:// 工作目录第二次解析不再发 workspace_get', async () => {
    rpc.mockResolvedValue({ path: '/data/operators/marcus/workspaces/cached-ws' });
    await expect(resolveAwbWorkspacePath('awb://cached-ws')).resolves.toBe(
      '/data/operators/marcus/workspaces/cached-ws',
    );
    await expect(resolveAwbWorkspacePath('awb://cached-ws')).resolves.toBe(
      '/data/operators/marcus/workspaces/cached-ws',
    );
    expect(rpc.mock.calls.filter((c) => c[0] === 'workspace_get')).toHaveLength(1);
  });

  it('同一个 ssh:// 工作目录第二次解析既不重建 scratch 也不再发 workspace_get', async () => {
    rpc.mockResolvedValue({ path: '/data/operators/marcus/workspaces/ssh-cached-srv-app' });
    await expect(resolveAwbWorkspacePath('ssh://cached/srv/app')).resolves.toBe(
      '/data/operators/marcus/workspaces/ssh-cached-srv-app',
    );
    await expect(resolveAwbWorkspacePath('ssh://cached/srv/app')).resolves.toBe(
      '/data/operators/marcus/workspaces/ssh-cached-srv-app',
    );
    expect(awbEnsureWorkspaceNamed).toHaveBeenCalledTimes(1);
    expect(rpc.mock.calls.filter((c) => c[0] === 'workspace_get')).toHaveLength(1);
  });

  it('兜底路径不进缓存 —— 一次网络抖动不该固化成整段时间的错路径', async () => {
    rpc.mockRejectedValue(new Error('node offline'));
    await expect(resolveAwbWorkspacePath('awb://flaky')).resolves.toBe(
      '/data/operators/awb/workspaces/flaky',
    );
    rpc.mockResolvedValue({ path: '/data/operators/marcus/workspaces/flaky' });
    await expect(resolveAwbWorkspacePath('awb://flaky')).resolves.toBe(
      '/data/operators/marcus/workspaces/flaky',
    );
  });

  // 换号靠凭证代际作废,不靠 TTL——同一桌面进程内 60 秒 TTL 窗口内
  // 换账号,不能让下一个账号读到上一个账号真实工作区路径的缓存值。
  it('凭证代际前进后, 命中的旧缓存视为未命中, 重新发 workspace_get', async () => {
    const { bumpAwbCredentialsGeneration } = await import('../../awb/store.js');
    rpc.mockResolvedValueOnce({ path: '/data/operators/alice/workspaces/default' });
    await expect(resolveAwbWorkspacePath('awb://default')).resolves.toBe(
      '/data/operators/alice/workspaces/default',
    );
    expect(rpc.mock.calls.filter((c) => c[0] === 'workspace_get')).toHaveLength(1);

    bumpAwbCredentialsGeneration();
    rpc.mockResolvedValueOnce({ path: '/data/operators/bob/workspaces/default' });
    await expect(resolveAwbWorkspacePath('awb://default')).resolves.toBe(
      '/data/operators/bob/workspaces/default',
    );
    expect(rpc.mock.calls.filter((c) => c[0] === 'workspace_get')).toHaveLength(2);
  });
});
