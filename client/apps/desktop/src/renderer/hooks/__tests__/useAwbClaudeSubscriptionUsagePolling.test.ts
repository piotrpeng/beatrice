// @vitest-environment jsdom
/**
 * useAwbClaudeSubscriptionUsage 的轮询纪律（E9c）：
 *
 *   1. 双实例共享一个 timer:两个 consumer 挂载只有一份 3 分钟周期在跑;
 *   2. 一轮 RPC singleflight:同帧双实例挂载只发一次 claude_subscription_usage;
 *   3. refcount 归零后 timer 停止、bridge 不再被读;
 *   4. hidden 停止轮询,visible 时若数据已过期立即补一次;
 *   5. 主动 refresh(force) 绕过 TTL;
 *   6. 节点一时查不到(429 / RPC 抛错)沿用上一份,明确没有订阅才清掉。
 */

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

function snapshot(pct: number) {
  return {
    configured: true,
    available: true,
    fiveHour: { utilization: pct, resetsAt: 1_800_000_100, severity: 'normal' },
    sevenDay: null,
    scoped: [],
    extraUsage: null,
    subscriptionType: 'max',
    source: 'oauth-endpoint',
    updatedAt: 1_800_000_000_000,
  };
}

describe('useAwbClaudeSubscriptionUsage polling discipline', () => {
  let rpc: ReturnType<typeof vi.fn>;
  let visibility: string;
  let identity: { configured: boolean; operator: string; nodeId: string };
  let changed: (snapshot: typeof identity) => void;

  function installBridge(): void {
    rpc = vi.fn(async () => ({ result: snapshot(40) }));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      awb: {
        get: async () => identity,
        rpc,
        onChanged: (cb: typeof changed) => { changed = cb; return () => {}; },
      },
    };
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    });
  }

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-20T00:00:00Z'));
    visibility = 'visible';
    identity = { configured: true, operator: 'marcus', nodeId: 'claude-node' };
    installBridge();
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  async function flush(): Promise<void> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }


  it.each(['node', 'operator'])('换%s立即丢掉旧订阅，失败也不能沿用', async (field) => {
    const { useAwbClaudeSubscriptionUsage } = await import('../useAwbClaudeSubscriptionUsage');
    const hook = renderHook(() => useAwbClaudeSubscriptionUsage(true));
    await flush();
    expect(hook.result.current.snapshot?.fiveHour?.utilization).toBe(40);
    rpc.mockRejectedValueOnce(new Error('new node unreachable'));
    identity = { ...identity, ...(field === 'node' ? { nodeId: 'codex-node' } : { operator: 'alice' }) };
    act(() => changed(identity));
    expect(hook.result.current.snapshot).toBeNull();
    await flush();
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(hook.result.current.snapshot).toBeNull();
    rpc.mockResolvedValueOnce({ result: snapshot(55) });
    act(() => hook.result.current.refresh());
    await flush();
    expect(hook.result.current.snapshot?.fiveHour?.utilization).toBe(55);
    hook.unmount();
  });

  it('旧节点请求晚返回不能覆盖新节点，A→B→A也不复活旧请求', async () => {
    const { useAwbClaudeSubscriptionUsage } = await import('../useAwbClaudeSubscriptionUsage');
    let resolveOld!: (value: unknown) => void;
    rpc.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
    const hook = renderHook(() => useAwbClaudeSubscriptionUsage(true));
    await flush();
    identity = { ...identity, nodeId: 'codex-node' };
    rpc.mockResolvedValueOnce({ result: { available: false, reason: 'missing_credentials' } });
    act(() => changed(identity));
    await flush();
    identity = { ...identity, nodeId: 'claude-node' };
    rpc.mockResolvedValueOnce({ result: snapshot(55) });
    act(() => changed(identity));
    await flush();
    expect(hook.result.current.snapshot?.fiveHour?.utilization).toBe(55);
    await act(async () => { resolveOld({ result: snapshot(40) }); });
    expect(hook.result.current.snapshot?.fiveHour?.utilization).toBe(55);
    hook.unmount();
  });

  it('同节点普通广播不清额度也不重复拉取，卸载期间换节点也清缓存', async () => {
    const { useAwbClaudeSubscriptionUsage } = await import('../useAwbClaudeSubscriptionUsage');
    const hook = renderHook(() => useAwbClaudeSubscriptionUsage(true));
    await flush();
    act(() => changed({ ...identity }));
    await flush();
    expect(rpc).toHaveBeenCalledTimes(1);
    hook.unmount();
    identity = { ...identity, nodeId: 'codex-node' };
    act(() => changed(identity));
    rpc.mockResolvedValueOnce({ result: { available: false, reason: 'missing_credentials' } });
    const next = renderHook(() => useAwbClaudeSubscriptionUsage(true));
    expect(next.result.current.snapshot).toBeNull();
    await flush();
    expect(next.result.current.snapshot).toBeNull();
    next.unmount();
  });

  it('双实例同帧挂载: 只发一次 RPC, 两个实例都拿到快照', async () => {
    const { useAwbClaudeSubscriptionUsage } = await import('../useAwbClaudeSubscriptionUsage');
    const first = renderHook(() => useAwbClaudeSubscriptionUsage(true));
    const second = renderHook(() => useAwbClaudeSubscriptionUsage(true));
    await flush();
    expect(first.result.current.status).toBe('ready');
    expect(second.result.current.status).toBe('ready');
    expect(first.result.current.snapshot?.fiveHour?.utilization).toBe(40);
    expect(rpc).toHaveBeenCalledTimes(1);
    first.unmount();
    second.unmount();
  });

  it('3 分钟轮询只跑一份 timer, 双实例不翻倍 RPC', async () => {
    const { useAwbClaudeSubscriptionUsage } = await import('../useAwbClaudeSubscriptionUsage');
    const first = renderHook(() => useAwbClaudeSubscriptionUsage(true));
    const second = renderHook(() => useAwbClaudeSubscriptionUsage(true));
    await flush();
    expect(first.result.current.status).toBe('ready');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3 * 60_000);
    });
    expect(rpc).toHaveBeenCalledTimes(2); // 初次 1 + 轮询 1(不是 3)

    first.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3 * 60_000);
    });
    expect(rpc).toHaveBeenCalledTimes(3); // 剩一个实例, 继续一轮

    second.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3 * 60_000);
    });
    expect(rpc).toHaveBeenCalledTimes(3); // refcount 归零, 不再轮询
  });

  it('hidden 停止轮询, visible 且数据过期时补一次', async () => {
    const { useAwbClaudeSubscriptionUsage } = await import('../useAwbClaudeSubscriptionUsage');
    const hook = renderHook(() => useAwbClaudeSubscriptionUsage(true));
    await flush();
    expect(hook.result.current.status).toBe('ready');
    expect(rpc).toHaveBeenCalledTimes(1);

    visibility = 'hidden';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9 * 60_000);
    });
    expect(rpc).toHaveBeenCalledTimes(1); // hidden 期间零轮询

    visibility = 'visible';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(rpc).toHaveBeenCalledTimes(2); // 过期了 → visible 立刻补一次
    hook.unmount();
  });

  it('visible 且数据未过期时不补拉, 恢复共享 timer 节奏', async () => {
    const { useAwbClaudeSubscriptionUsage } = await import('../useAwbClaudeSubscriptionUsage');
    const hook = renderHook(() => useAwbClaudeSubscriptionUsage(true));
    await flush();
    expect(hook.result.current.status).toBe('ready');
    expect(rpc).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    visibility = 'hidden';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    visibility = 'visible';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
    });
    // 数据只有 2 分钟新, 3 分钟窗口内 → visible 不补拉。
    expect(rpc).toHaveBeenCalledTimes(1);

    // 到 3 分钟:共享 timer 恢复节奏, 恰好补一轮。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(rpc).toHaveBeenCalledTimes(2);
    hook.unmount();
  });

  it('refresh(true) 强制立刻重拉', async () => {
    const { useAwbClaudeSubscriptionUsage } = await import('../useAwbClaudeSubscriptionUsage');
    const hook = renderHook(() => useAwbClaudeSubscriptionUsage(true));
    await flush();
    expect(hook.result.current.status).toBe('ready');
    expect(rpc).toHaveBeenCalledTimes(1);

    act(() => {
      hook.result.current.refresh(true);
    });
    await flush();
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(rpc.mock.calls[1]).toEqual(['claude_subscription_usage', { force: true }]);
    hook.unmount();
  });

  async function pollWith(next: unknown): Promise<void> {
    rpc.mockImplementationOnce(async () => {
      if (next instanceof Error) throw next;
      return { result: next };
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3 * 60_000);
    });
  }

  it('节点被上游限流时沿用上一份订阅窗口', async () => {
    const { useAwbClaudeSubscriptionUsage } = await import('../useAwbClaudeSubscriptionUsage');
    const hook = renderHook(() => useAwbClaudeSubscriptionUsage(true));
    await flush();
    expect(hook.result.current.snapshot?.fiveHour?.utilization).toBe(40);

    await pollWith({
      available: false,
      reason: 'rate_limited',
    });
    expect(hook.result.current.available).toBe(true);
    expect(hook.result.current.reason).toBe('rate_limited');
    expect(hook.result.current.snapshot?.fiveHour?.utilization).toBe(40);
    expect(hook.result.current.snapshot?.updatedAt).toBe(1_800_000_000_000);

    await pollWith(snapshot(55));
    expect(hook.result.current.reason).toBeNull();
    expect(hook.result.current.snapshot?.fiveHour?.utilization).toBe(55);
    hook.unmount();
  });

  it('RPC 抛错时沿用上一份', async () => {
    const { useAwbClaudeSubscriptionUsage } = await import('../useAwbClaudeSubscriptionUsage');
    const hook = renderHook(() => useAwbClaudeSubscriptionUsage(true));
    await flush();

    await pollWith(new Error('fetch failed'));
    expect(hook.result.current.status).toBe('error');
    expect(hook.result.current.available).toBe(true);
    expect(hook.result.current.snapshot?.fiveHour?.utilization).toBe(40);
    hook.unmount();
  });

  it('从没拿到过数据时查不到照旧不显示', async () => {
    rpc.mockImplementationOnce(async () => ({ result: { available: false, reason: 'rate_limited' } }));
    const { useAwbClaudeSubscriptionUsage } = await import('../useAwbClaudeSubscriptionUsage');
    const hook = renderHook(() => useAwbClaudeSubscriptionUsage(true));
    await flush();
    expect(hook.result.current.available).toBe(false);
    expect(hook.result.current.snapshot).toBeNull();
    hook.unmount();
  });

  it.each(['gateway', 'unauthorized', 'missing_credentials', 'empty'])(
    '节点明确说没有订阅(%s)时清掉上一份',
    async (reason) => {
      const { useAwbClaudeSubscriptionUsage } = await import('../useAwbClaudeSubscriptionUsage');
      const hook = renderHook(() => useAwbClaudeSubscriptionUsage(true));
      await flush();
      expect(hook.result.current.available).toBe(true);

      await pollWith({ available: false, reason });
      expect(hook.result.current.available).toBe(false);
      expect(hook.result.current.snapshot).toBeNull();
      hook.unmount();
    },
  );
});
