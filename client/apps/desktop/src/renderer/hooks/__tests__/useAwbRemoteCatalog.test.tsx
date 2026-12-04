// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn: vi.fn() }),
}));

function catalog(model: string, source = 'gateway', authMode = 'gateway') {
  return {
    availableModels: [
      {
        id: model,
        displayName: model,
        contextWindow: 200_000,
        efforts: ['low', 'high'],
        defaultEffort: 'high',
      },
    ],
    defaultModel: model,
    source,
    auth_mode: authMode,
    effortLevels: [],
    permissionModes: [],
    hasFastMode: false,
  };
}

type RpcFn = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

interface AwbBridge {
  team?: { onEvent: (fn: (event: unknown) => void) => () => void; startEvents: () => Promise<boolean> };
  awb: {
    rpc: RpcFn;
    onChanged: (cb: (snap: unknown) => void) => () => void;
  };
}

function setAwbRpc(rpc: RpcFn): { changedListeners: Array<(snap: unknown) => void>; bridge: AwbBridge } {
  const changedListeners: Array<(snap: unknown) => void> = [];
  const bridge: AwbBridge = {
    awb: {
      rpc,
      onChanged: (cb: (snap: unknown) => void) => {
        changedListeners.push(cb);
        return () => {
          const i = changedListeners.indexOf(cb);
          if (i >= 0) changedListeners.splice(i, 1);
        };
      },
    },
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = bridge;
  return { changedListeners, bridge };
}

function broadcast(changedListeners: Array<(snap: unknown) => void>, snap: unknown): void {
  for (const cb of changedListeners) cb(snap);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

describe('useAwbRemoteCatalog cache', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useRealTimers();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('deduplicates concurrent catalog requests', async () => {
    const pending = deferred<unknown>();
    const rpc = vi.fn(() => pending.promise);
    setAwbRpc(rpc);
    const { useAwbRemoteCatalog } = await import('../useAwbRemoteCatalog');

    const first = renderHook(() => useAwbRemoteCatalog('awb'));
    const second = renderHook(() => useAwbRemoteCatalog('awb'));
    expect(rpc).toHaveBeenCalledOnce();

    await act(async () => pending.resolve({ result: catalog('model-a') }));
    await waitFor(() => expect(first.result.current.startModel).toBe('model-a'));
    expect(second.result.current.startModel).toBe('model-a');
    first.unmount();
    second.unmount();
  });

  it('refreshes on notification without polling idle catalogs', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-18T00:00:00Z'));
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({ result: catalog('model-a') })
      .mockResolvedValueOnce({ result: catalog('model-b') });
    const { bridge } = setAwbRpc(rpc);
    let signal = (_event: unknown) => {};
    bridge.team = { onEvent: callback => { signal = callback; return () => {}; }, startEvents: async () => true };
    const { useAwbRemoteCatalog } = await import('../useAwbRemoteCatalog');
    const hook = renderHook(() => useAwbRemoteCatalog('awb'));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(hook.result.current.startModel).toBe('model-a');

    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(rpc).toHaveBeenCalledTimes(1);
    await act(async () => { signal({ type: 'model_catalog:changed' }); });
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(hook.result.current.startModel).toBe('model-b');
    hook.unmount();
  });

  it('读取失败的兜底目录不按 60 秒缓存，Server 回来后几秒内重拉到完整目录', async () => {
    // Server 重启期间 RPC 失败 → 空目录兜底。兜底只是「这次没读到」，不能像正常目录一样
    // 缓存满一个 TTL，否则 Server 已经起来了界面还要空着等到下一轮。两个引擎同一套逻辑。
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-18T00:00:00Z'));
    let serverUp = false;
    const rpc = vi.fn((_method: string, params?: Record<string, unknown>) =>
      serverUp
        ? Promise.resolve({ result: catalog(params?.agent === 'codex' ? 'gpt-x' : 'claude-x') })
        : Promise.reject(new Error('connect ECONNREFUSED')),
    );
    setAwbRpc(rpc);
    const { useAwbRemoteCatalog } = await import('../useAwbRemoteCatalog');
    const claude = renderHook(() => useAwbRemoteCatalog('awb', 'claude-code'));
    const codex = renderHook(() => useAwbRemoteCatalog('awb', 'codex'));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(codex.result.current.error).toBe('connect ECONNREFUSED');
    expect(claude.result.current.error).toBe('connect ECONNREFUSED');

    serverUp = true;
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(codex.result.current.startModel).toBe('gpt-x');
    expect(codex.result.current.error).toBeNull();
    expect(claude.result.current.startModel).toBe('claude-x');
    claude.unmount();
    codex.unmount();
  });

  it('引擎没配模型时是正常的空目录，既不报错也不重复查询', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-18T00:00:00Z'));
    const rpc = vi.fn().mockResolvedValue({
      result: { availableModels: [], source: 'chatgpt', error: null, effortLevels: [], permissionModes: [] },
    });
    setAwbRpc(rpc);
    const { useAwbRemoteCatalog } = await import('../useAwbRemoteCatalog');
    const codex = renderHook(() => useAwbRemoteCatalog('awb', 'codex'));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(codex.result.current.error).toBeNull();
    expect(codex.result.current.capabilities?.availableModels).toEqual([]);

    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(rpc).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(rpc).toHaveBeenCalledTimes(1);
    codex.unmount();
  });

  it('TTL 内 remount 零 RPC, 过期后 singleflight 恰好一轮', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-18T00:00:00Z'));
    const rpc = vi.fn().mockResolvedValue({ result: catalog('model-a') });
    setAwbRpc(rpc);
    const { useAwbRemoteCatalog } = await import('../useAwbRemoteCatalog');

    const first = renderHook(() => useAwbRemoteCatalog('awb'));
    await act(async () => Promise.resolve());
    expect(first.result.current.startModel).toBe('model-a');
    expect(rpc).toHaveBeenCalledTimes(1);
    first.unmount();

    // TTL 内 remount:零 RPC,直接复用缓存。
    const second = renderHook(() => useAwbRemoteCatalog('awb'));
    await act(async () => Promise.resolve());
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(second.result.current.startModel).toBe('model-a');
    second.unmount();

    // 过期后两个 consumer 同时挂载:singleflight,恰好再一轮。
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    const third = renderHook(() => useAwbRemoteCatalog('awb'));
    const fourth = renderHook(() => useAwbRemoteCatalog('awb'));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(third.result.current.startModel).toBe('model-a');
    expect(fourth.result.current.startModel).toBe('model-a');
    third.unmount();
    fourth.unmount();
  });

  it('agent_capabilities 是唯一来源: 失败时不再回落 model_list', async () => {
    const rpc = vi.fn().mockRejectedValue(new Error('unsupported'));
    setAwbRpc(rpc);
    const { useAwbRemoteCatalog } = await import('../useAwbRemoteCatalog');
    const hook = renderHook(() => useAwbRemoteCatalog('awb'));

    await waitFor(() => expect(hook.result.current.loading).toBe(false));
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(['agent_capabilities']);
    expect(hook.result.current.startModel).toBeNull();
    expect(hook.result.current.capabilities?.availableModels ?? []).toEqual([]);
    expect(hook.result.current.source).toBe('unavailable');
    expect(hook.result.current.error).toBe('unsupported');
    hook.unmount();
  });

  it('names no model when both RPC methods fail', async () => {
    // 够不着 Server 时不能编一个模型出来:它会进模型选择器、被新会话选中,
    // 而网关未必供得出来。目录空 + error,让用户看到失败并重试。
    const rpc = vi.fn().mockRejectedValue(new Error('offline'));
    setAwbRpc(rpc);
    const { useAwbRemoteCatalog } = await import('../useAwbRemoteCatalog');
    const hook = renderHook(() => useAwbRemoteCatalog('awb'));

    await waitFor(() => expect(hook.result.current.loading).toBe(false));
    expect(hook.result.current.startModel).toBeNull();
    expect(hook.result.current.capabilities?.availableModels ?? []).toEqual([]);
    expect(hook.result.current.source).toBe('unavailable');
    expect(hook.result.current.error).toBe('offline');
    hook.unmount();
  });

  it('exposes authMode from the catalog payload', async () => {
    const rpc = vi.fn().mockResolvedValue({
      result: catalog('claude-sonnet-4-5', 'anthropic', 'claude_subscription'),
    });
    setAwbRpc(rpc);
    const { useAwbRemoteCatalog } = await import('../useAwbRemoteCatalog');
    const hook = renderHook(() => useAwbRemoteCatalog('awb'));
    await waitFor(() => expect(hook.result.current.startModel).toBe('claude-sonnet-4-5'));
    expect(hook.result.current.authMode).toBe('claude_subscription');
    hook.unmount();
  });

  it('keeps a separate cache per agent so Codex never reuses Claude catalog', async () => {
    const rpc = vi.fn((method: string, params?: Record<string, unknown>) => {
      if (method !== 'agent_capabilities') return Promise.reject(new Error('unsupported'));
      const agent = params?.agent;
      return Promise.resolve({
        result: catalog(agent === 'codex' ? 'gpt-5.5-codex' : 'claude-sonnet-4-5'),
      });
    });
    setAwbRpc(rpc);
    const { useAwbRemoteCatalog } = await import('../useAwbRemoteCatalog');

    const claude = renderHook(() => useAwbRemoteCatalog('awb', 'claude-code'));
    const codex = renderHook(() => useAwbRemoteCatalog('awb', 'codex'));

    await waitFor(() => expect(claude.result.current.startModel).toBe('claude-sonnet-4-5'));
    await waitFor(() => expect(codex.result.current.startModel).toBe('gpt-5.5-codex'));
    expect(rpc).toHaveBeenCalledWith('agent_capabilities', { agent: 'claude-code' });
    expect(rpc).toHaveBeenCalledWith('agent_capabilities', { agent: 'codex' });
    claude.unmount();
    codex.unmount();
  });

  it('凭证身份变化(awb:changed 带新 operator)清掉全部引擎缓存并重拉', async () => {
    const rpc = vi.fn((method: string, params?: Record<string, unknown>) =>
      Promise.resolve({
        result: catalog(
          params?.agent === 'codex' ? 'gpt-5.5-codex' : 'claude-sonnet-4-5',
          'gateway',
          'claude_subscription',
        ),
      }),
    );
    const { changedListeners } = setAwbRpc(rpc);
    const { useAwbRemoteCatalog } = await import('../useAwbRemoteCatalog');

    const claude = renderHook(() => useAwbRemoteCatalog('awb', 'claude-code'));
    const codex = renderHook(() => useAwbRemoteCatalog('awb', 'codex'));
    await waitFor(() => expect(claude.result.current.startModel).toBe('claude-sonnet-4-5'));
    await waitFor(() => expect(codex.result.current.startModel).toBe('gpt-5.5-codex'));
    expect(rpc).toHaveBeenCalledTimes(2);
    claude.unmount();
    codex.unmount();

    // 换账号登录:身份变了,两份引擎缓存都必须作废。
    broadcast(changedListeners, {
      configured: true,
      operator: 'bob',
      nodeId: 'node-2',
      controlPlaneUrl: 'http://cp',
    });
    const claude2 = renderHook(() => useAwbRemoteCatalog('awb', 'claude-code'));
    const codex2 = renderHook(() => useAwbRemoteCatalog('awb', 'codex'));
    await waitFor(() => expect(claude2.result.current.startModel).toBe('claude-sonnet-4-5'));
    await waitFor(() => expect(codex2.result.current.startModel).toBe('gpt-5.5-codex'));
    expect(rpc).toHaveBeenCalledTimes(4);
    claude2.unmount();
    codex2.unmount();
  });

  it('身份未变的其他广播(workspace 变更)不清目录缓存', async () => {
    const rpc = vi.fn().mockResolvedValue({
      result: catalog('claude-sonnet-4-5', 'gateway', 'claude_subscription'),
    });
    const { changedListeners } = setAwbRpc(rpc);
    const { useAwbRemoteCatalog } = await import('../useAwbRemoteCatalog');

    // 登录先发生:身份确立之后,后续 workspace 类广播不应抖动目录缓存。
    broadcast(changedListeners, {
      configured: true,
      operator: 'alice',
      nodeId: 'node-1',
      controlPlaneUrl: 'http://cp',
    });
    const hook = renderHook(() => useAwbRemoteCatalog('awb'));
    await waitFor(() => expect(hook.result.current.startModel).toBe('claude-sonnet-4-5'));
    expect(rpc).toHaveBeenCalledTimes(1);
    hook.unmount();

    // 身份未变的广播(workspace 变更):不动缓存。
    broadcast(changedListeners, {
      configured: true,
      operator: 'alice',
      nodeId: 'node-1',
      controlPlaneUrl: 'http://cp',
    });
    const second = renderHook(() => useAwbRemoteCatalog('awb'));
    await act(async () => Promise.resolve());
    expect(rpc).toHaveBeenCalledTimes(1); // TTL 内 + 身份未变 → 零新 RPC
    expect(second.result.current.startModel).toBe('claude-sonnet-4-5');
    second.unmount();
  });
});
