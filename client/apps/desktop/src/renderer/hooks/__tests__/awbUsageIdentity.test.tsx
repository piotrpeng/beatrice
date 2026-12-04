// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const usage = (usedPercent: number) => ({ primary: { usedPercent, windowMinutes: 300 }, source: 'codex-app-server' });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('额度随节点身份刷新', () => {
  let identity: { configured: boolean; operator: string; nodeId: string };
  let changed: (value: typeof identity) => void;
  let getAccount: ReturnType<typeof vi.fn>;
  let rpc: ReturnType<typeof vi.fn>;
  let pushes: Array<(snapshot: unknown) => void>;
  let onEvent: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.resetModules();
    identity = { configured: true, operator: 'marcus', nodeId: 'codex-node' };
    pushes = [];
    onEvent = vi.fn(() => () => {});
    getAccount = vi.fn(async () => usage(40));
    rpc = vi.fn(async () => ({ result: { used: 40, limit: 100, resetsAt: null } }));
    (window as any).electronAPI = {
      awb: { get: async () => identity, onChanged: (cb: typeof changed) => { changed = cb; return () => {}; }, rpc },
      maker: { onEvent, usage: { getAccount, onCodexAccountChanged: (cb: (snapshot: unknown) => void) => { pushes.push(cb); return () => {}; } } },
    };
  });
  afterEach(() => { delete (window as any).electronAPI; });

  it.each(['node', 'operator'])('Codex 换%s后立即隐藏旧额度并读取新额度', async (field) => {
    const { useAccountUsage } = await import('../useAccountUsage');
    const hook = renderHook(() => useAccountUsage(undefined, 'codex'));
    await waitFor(() => expect(hook.result.current?.primary?.usedPercent).toBe(40));
    const next = deferred<ReturnType<typeof usage> | null>();
    getAccount.mockReturnValue(next.promise);
    identity = { ...identity, ...(field === 'node' ? { nodeId: 'claude-node' } : { operator: 'alice' }) };
    act(() => changed(identity));
    expect(hook.result.current).toBeNull();
    await act(async () => { next.resolve(usage(55)); });
    expect(hook.result.current?.primary?.usedPercent).toBe(55);
    hook.unmount();
  });

  it('Codex 换节点前的查询晚返回不覆盖当前节点，卸载后也不残留', async () => {
    const { useAccountUsage } = await import('../useAccountUsage');
    const hook = renderHook(() => useAccountUsage(undefined, 'codex'));
    await waitFor(() => expect(hook.result.current?.primary?.usedPercent).toBe(40));
    const old = deferred<ReturnType<typeof usage>>();
    getAccount.mockReturnValueOnce(old.promise);
    identity = { ...identity, nodeId: 'node-b' };
    act(() => changed(identity));
    await waitFor(() => expect(getAccount).toHaveBeenCalledTimes(3));
    getAccount.mockResolvedValue(usage(55));
    identity = { ...identity, nodeId: 'node-c' };
    act(() => changed(identity));
    await waitFor(() => expect(hook.result.current?.primary?.usedPercent).toBe(55));
    await act(async () => { old.resolve(usage(10)); });
    expect(hook.result.current?.primary?.usedPercent).toBe(55);
    hook.unmount();
    identity = { ...identity, nodeId: 'node-d' };
    act(() => changed(identity));
    getAccount.mockResolvedValue(null);
    const next = renderHook(() => useAccountUsage(undefined, 'codex'));
    expect(next.result.current).toBeNull();
    next.unmount();
  });

  it('旧身份已经排队的广播不能重新装入额度，AWB不直接消费无归属的原始推送', async () => {
    const { useAccountUsage } = await import('../useAccountUsage');
    const hook = renderHook(() => useAccountUsage('session-a', 'codex'));
    await waitFor(() => expect(hook.result.current?.primary?.usedPercent).toBe(40));
    expect(onEvent).not.toHaveBeenCalled();
    const oldPushes = [...pushes];
    getAccount.mockReturnValue(new Promise(() => {}));
    identity = { ...identity, nodeId: 'claude-node' };
    act(() => changed(identity));
    expect(hook.result.current).toBeNull();
    act(() => { for (const push of oldPushes) push(usage(10)); });
    expect(hook.result.current).toBeNull();
    act(() => { for (const push of pushes.slice(oldPushes.length)) push(usage(55)); });
    expect(hook.result.current?.primary?.usedPercent).toBe(55);
    hook.unmount();
  });

  it('个人额度换节点立即重查，旧节点晚到的数据不能复活', async () => {
    const { useAwbPersonalQuota } = await import('../useAwbPersonalQuota');
    const hook = renderHook(() => useAwbPersonalQuota(true));
    await waitFor(() => expect(hook.result.current?.used).toBe(40));
    const old = deferred<unknown>();
    rpc.mockReturnValueOnce(old.promise);
    identity = { ...identity, nodeId: 'node-b' };
    act(() => changed(identity));
    expect(hook.result.current).toBeNull();
    rpc.mockResolvedValue({ result: { used: 55, limit: 100, resetsAt: null } });
    identity = { ...identity, nodeId: 'node-c' };
    act(() => changed(identity));
    await waitFor(() => expect(hook.result.current?.used).toBe(55));
    await act(async () => { old.resolve({ result: { used: 10, limit: 100, resetsAt: null } }); });
    expect(hook.result.current?.used).toBe(55);
    hook.unmount();
  });

  it('个人额度刷新失败时保留数值，重试成功后清除错误', async () => {
    const { useAwbPersonalQuota, useAwbPersonalQuotaStatus, retryAwbPersonalQuota } =
      await import('../useAwbPersonalQuota');
    const hook = renderHook(() => ({
      quota: useAwbPersonalQuota(true),
      status: useAwbPersonalQuotaStatus(true),
    }));
    await waitFor(() => expect(hook.result.current.quota?.used).toBe(40));
    rpc.mockRejectedValueOnce(new Error('temporarily unavailable'));
    act(retryAwbPersonalQuota);
    await waitFor(() => expect(hook.result.current.status.failed).toBe(true));
    expect(hook.result.current.quota?.used).toBe(40);
    rpc.mockResolvedValueOnce({ result: { used: 55, limit: 100, resetsAt: null } });
    act(retryAwbPersonalQuota);
    await waitFor(() => expect(hook.result.current.quota?.used).toBe(55));
    expect(hook.result.current.status).toEqual({ failed: false, refreshing: false });
    hook.unmount();
  });

  it('初始化身份晚到时不覆盖新的迁移广播；同节点广播不重复查额度', async () => {
    const initial = deferred<typeof identity>();
    (window as any).electronAPI.awb.get = () => initial.promise;
    const { useAccountUsage } = await import('../useAccountUsage');
    const hook = renderHook(() => useAccountUsage(undefined, 'codex'));
    await waitFor(() => expect(hook.result.current?.primary?.usedPercent).toBe(40));
    identity = { ...identity, nodeId: 'node-b' };
    act(() => changed(identity));
    await waitFor(() => expect(getAccount).toHaveBeenCalledTimes(2));
    await act(async () => { initial.resolve({ ...identity, nodeId: 'codex-node' }); });
    act(() => changed({ ...identity }));
    expect(getAccount).toHaveBeenCalledTimes(2);
    hook.unmount();
  });
});
