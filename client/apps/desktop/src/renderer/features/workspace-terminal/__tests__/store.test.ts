import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __resetAwbIdentityForTesting,
  __setBucketForTesting,
  __triggerAwbIdentityChangeForTesting,
  _resetStore,
  addTerminal,
  closeTerminal,
  ensureHydrated,
  getBucket,
  patchTerminalState,
  setActiveTerminal,
  subscribe,
} from '../store';

/**
 * 工作区级终端 store 的行为判据。核心不变量：键是 workspaceKey，两个工作区互不
 * 串（这是本次改造要解决的问题 —— 原来按 sessionId 分桶，同一台机器会被拆开、
 * 不同工作区又会互相淘汰）。
 */

interface FakeIpc {
  list: ReturnType<typeof vi.fn>;
  upsert: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  setActive: ReturnType<typeof vi.fn>;
  reorder: ReturnType<typeof vi.fn>;
}

function installIpc(overrides: Partial<FakeIpc> = {}): FakeIpc {
  const ipc: FakeIpc = {
    list: vi.fn().mockResolvedValue({ tabs: [], activeTabId: null }),
    upsert: vi.fn().mockResolvedValue({ ok: true }),
    close: vi.fn().mockResolvedValue({ ok: true }),
    setActive: vi.fn().mockResolvedValue({ ok: true }),
    reorder: vi.fn().mockResolvedValue({ ok: true }),
    ...overrides,
  };
  (globalThis as unknown as { window: unknown }).window = {
    electronAPI: { localDb: { workspaceTerminalTabs: ipc } },
  };
  return ipc;
}

beforeEach(() => {
  _resetStore();
  __resetAwbIdentityForTesting();
  vi.restoreAllMocks();
});

describe('workspace terminal store', () => {
  it('hydrates a workspace bucket from IPC', async () => {
    const ipc = installIpc({
      list: vi.fn().mockResolvedValue({
        tabs: [{ id: 't1', state: { title: 'a' } }],
        activeTabId: 't1',
      }),
    });
    await ensureHydrated('awb://default');
    expect(ipc.list).toHaveBeenCalledWith({ workspaceKey: 'awb://default' });
    expect(getBucket('awb://default')).toEqual({
      hydrated: true,
      tabs: [{ id: 't1', state: { title: 'a' } }],
      activeTabId: 't1',
    });
  });

  it('keeps two workspaces in separate buckets', async () => {
    installIpc();
    __setBucketForTesting('awb://alpha', {
      hydrated: true,
      tabs: [{ id: 'a1', createdAt: 0, state: null }],
      activeTabId: 'a1',
    });
    __setBucketForTesting('awb://beta', {
      hydrated: true,
      tabs: [{ id: 'b1', createdAt: 0, state: null }],
      activeTabId: 'b1',
    });
    expect(getBucket('awb://alpha').tabs.map((t) => t.id)).toEqual(['a1']);
    expect(getBucket('awb://beta').tabs.map((t) => t.id)).toEqual(['b1']);
  });

  it('does not read another workspace cache on a miss', () => {
    installIpc();
    __setBucketForTesting('awb://alpha', { hydrated: true, tabs: [], activeTabId: null });
    // cache miss 返回稳定的未 hydrate 单例 —— useSyncExternalStore 依赖这个引用稳定。
    const miss = getBucket('awb://beta');
    expect(miss.hydrated).toBe(false);
    expect(getBucket('awb://beta')).toBe(miss);
  });

  it('adds a terminal and persists it under the workspace key', async () => {
    const ipc = installIpc();
    __setBucketForTesting('awb://default', { hydrated: true, tabs: [], activeTabId: null });

    const tab = await addTerminal('awb://default', { title: '' });

    expect(ipc.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ id: tab.id, workspaceKey: 'awb://default', position: 0 }),
    );
    // 新加的终端成为激活项。
    expect(getBucket('awb://default').activeTabId).toBe(tab.id);
    expect(getBucket('awb://default').tabs).toHaveLength(1);
  });

  it('rolls back the optimistic add when the write fails', async () => {
    const ipc = installIpc({ upsert: vi.fn().mockRejectedValue(new Error('boom')) });
    __setBucketForTesting('awb://default', { hydrated: true, tabs: [], activeTabId: null });

    await expect(addTerminal('awb://default')).rejects.toThrow('boom');

    expect(getBucket('awb://default').tabs).toHaveLength(0);
    expect(getBucket('awb://default').activeTabId).toBeNull();
    expect(ipc.setActive).not.toHaveBeenCalled();
  });

  it('closes a terminal and moves the active marker to a neighbour', async () => {
    const ipc = installIpc();
    __setBucketForTesting('awb://default', {
      hydrated: true,
      tabs: [
        { id: 't1', createdAt: 0, state: null },
        { id: 't2', createdAt: 0, state: null },
      ],
      activeTabId: 't2',
    });

    await closeTerminal('awb://default', 't2');

    expect(ipc.close).toHaveBeenCalledWith({ id: 't2' });
    expect(getBucket('awb://default').tabs.map((t) => t.id)).toEqual(['t1']);
    expect(getBucket('awb://default').activeTabId).toBe('t1');
    expect(ipc.setActive).toHaveBeenCalledWith({ workspaceKey: 'awb://default', id: 't1' });
  });

  it('treats NOT_FOUND on close as already gone', async () => {
    const err = new Error('[NOT_FOUND] terminal t1 not found');
    const ipc = installIpc({ close: vi.fn().mockRejectedValue(err) });
    __setBucketForTesting('awb://default', {
      hydrated: true,
      tabs: [{ id: 't1', createdAt: 0, state: null }],
      activeTabId: 't1',
    });

    // 行本就不在 = 与 cache 一致，不当失败；也不该把 tab 插回去。
    await expect(closeTerminal('awb://default', 't1')).resolves.toBeUndefined();
    expect(getBucket('awb://default').tabs).toHaveLength(0);
  });

  it('rolls back the optimistic close when the write fails for other reasons', async () => {
    const ipc = installIpc({ close: vi.fn().mockRejectedValue(new Error('db down')) });
    __setBucketForTesting('awb://default', {
      hydrated: true,
      tabs: [{ id: 't1', createdAt: 0, state: null }],
      activeTabId: 't1',
    });

    await expect(closeTerminal('awb://default', 't1')).rejects.toThrow('db down');
    expect(getBucket('awb://default').tabs.map((t) => t.id)).toEqual(['t1']);
    expect(getBucket('awb://default').activeTabId).toBe('t1');
  });

  it('ignores activation of an id that is not in the bucket', async () => {
    const ipc = installIpc();
    __setBucketForTesting('awb://default', {
      hydrated: true,
      tabs: [{ id: 't1', createdAt: 0, state: null }],
      activeTabId: 't1',
    });

    // closeTerminal 与点击并发时会出现这种输入；不能把 active 指到不存在的 id。
    await setActiveTerminal('awb://default', 'gone');
    expect(getBucket('awb://default').activeTabId).toBe('t1');
    expect(ipc.setActive).not.toHaveBeenCalled();
  });

  it('notifies subscribers only for the changed workspace', () => {
    installIpc();
    __setBucketForTesting('awb://alpha', { hydrated: true, tabs: [], activeTabId: null });
    __setBucketForTesting('awb://beta', { hydrated: true, tabs: [], activeTabId: null });

    const seen: string[] = [];
    const off = subscribe((key) => seen.push(key));
    patchTerminalState('awb://alpha', 'missing', () => null);
    // 找不到 tab 的 patch 是 noop，不该广播。
    expect(seen).toEqual([]);

    __setBucketForTesting('awb://alpha', {
      hydrated: true,
      tabs: [{ id: 'x', createdAt: 0, state: null }],
      activeTabId: 'x',
    });
    expect(seen).toEqual(['awb://alpha']);
    off();
  });

  it('patches terminal state through the workspace store', () => {
    const ipc = installIpc();
    __setBucketForTesting('awb://default', {
      hydrated: true,
      tabs: [{ id: 't1', createdAt: 0, state: { exited: null } }],
      activeTabId: 't1',
    });

    patchTerminalState('awb://default', 't1', (current) => ({
      ...(current as Record<string, unknown>),
      exited: { code: 1, reason: 'capacity' },
    }));

    expect(getBucket('awb://default').tabs[0].state).toEqual({
      exited: { code: 1, reason: 'capacity' },
    });
    expect(ipc.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ id: 't1', workspaceKey: 'awb://default' }),
    );
  });
});

// 换 AWB 账号后,上一个账号缓存的终端列表不能被下一个账号复用。
describe('AWB identity change clears cached buckets', () => {
  it('身份变化时清空 cache,bucket 变回未 hydrated,但订阅者仍收到通知', () => {
    installIpc();
    // 先建立基线身份(alice 已登录)——第一次观察到的事件只记基线,不清缓存;
    // 这一步之后再种测试数据,才对应生产里"cache 里的行都是当前身份 alice 建的"。
    __triggerAwbIdentityChangeForTesting({
      configured: true,
      controlPlaneUrl: 'http://cp.example',
      operator: 'alice',
      user: null,
      displayName: null,
      nodeId: null,
      nodeExpiresAt: null,
      lastOkAt: null,
      lastError: null,
      offline: false,
    });
    __setBucketForTesting('awb://default', {
      hydrated: true,
      tabs: [{ id: 't1', createdAt: 0, state: null }],
      activeTabId: 't1',
    });

    const seen: string[] = [];
    const off = subscribe((key) => seen.push(key));

    // 换成 bob → 身份真的变了,清空 + 对原有 key 广播。
    __triggerAwbIdentityChangeForTesting({
      configured: true,
      controlPlaneUrl: 'http://cp.example',
      operator: 'bob',
      user: null,
      displayName: null,
      nodeId: null,
      nodeExpiresAt: null,
      lastOkAt: null,
      lastError: null,
      offline: false,
    });

    expect(getBucket('awb://default')).toEqual({ hydrated: false, tabs: [], activeTabId: null });
    expect(seen).toEqual(['awb://default']);
    off();
  });

  it('登出(身份变空)也算一次变化', () => {
    installIpc();
    __triggerAwbIdentityChangeForTesting({
      configured: true,
      controlPlaneUrl: 'http://cp.example',
      operator: 'alice',
      user: null,
      displayName: null,
      nodeId: null,
      nodeExpiresAt: null,
      lastOkAt: null,
      lastError: null,
      offline: false,
    });
    __setBucketForTesting('awb://default', { hydrated: true, tabs: [], activeTabId: null });
    expect(getBucket('awb://default').hydrated).toBe(true);

    __triggerAwbIdentityChangeForTesting({
      configured: false,
      controlPlaneUrl: '',
      operator: null,
      user: null,
      displayName: null,
      nodeId: null,
      nodeExpiresAt: null,
      lastOkAt: null,
      lastError: null,
      offline: false,
    });
    expect(getBucket('awb://default').hydrated).toBe(false);
  });

  it('还没有基线时收到的第一条广播只记基线,不清已有缓存', () => {
    installIpc();
    __setBucketForTesting('awb://default', { hydrated: true, tabs: [], activeTabId: null });
    __triggerAwbIdentityChangeForTesting({
      configured: true,
      controlPlaneUrl: 'http://cp.example',
      operator: 'alice',
      user: null,
      displayName: null,
      nodeId: null,
      nodeExpiresAt: null,
      lastOkAt: 1,
      lastError: null,
      offline: false,
    });
    expect(getBucket('awb://default').hydrated).toBe(true);
  });

  it('同身份重复广播不清 cache(相同身份不动)', () => {
    installIpc();
    const snap = {
      configured: true,
      controlPlaneUrl: 'http://cp.example',
      operator: 'alice',
      user: null,
      displayName: null,
      nodeId: null,
      nodeExpiresAt: null,
      lastOkAt: null,
      lastError: null,
      offline: false,
    };
    __triggerAwbIdentityChangeForTesting(snap);
    __setBucketForTesting('awb://default', { hydrated: true, tabs: [], activeTabId: null });
    // 同一个身份再广播一次(如 test-connection 刷新 lastOkAt)不该把刚 hydrate 的清掉。
    __triggerAwbIdentityChangeForTesting({ ...snap });
    expect(getBucket('awb://default').hydrated).toBe(true);
  });
});
