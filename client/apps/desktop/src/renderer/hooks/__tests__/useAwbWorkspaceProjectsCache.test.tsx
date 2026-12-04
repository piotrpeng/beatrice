// @vitest-environment jsdom
/**
 * useAwbWorkspaceProjects 的跨实例缓存。
 *
 * 每个新挂载的实例本来都要等一次 workspace_list 往返才 ready，等待期间调用方只能
 * 干等（首条 `/learn` 这类桌面斜杠命令的派发闸就卡在这儿）。缓存让新实例直接以上
 * 一次的结果起步，后台照常重拉；换账号时必须丢掉，否则会拿上一个账号的列表放行。
 */

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../shared/awbProductMode', () => ({
  awbRequireRemoteWorkspace: () => true,
}));

vi.mock('@/hooks/useKnownAwbProjects', () => ({
  sshScratchWorkspaceNames: () => new Set<string>(),
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { useAwbWorkspaceProjects } from '../useAwbWorkspaceProjects';

let rpc: ReturnType<typeof vi.fn>;
let changedListeners: Array<() => void>;

function installAwbBridge(workspaces: string[]): void {
  changedListeners = [];
  rpc = vi.fn(async (method: string) =>
    method === 'workspace_list' ? { workspaces: workspaces.map((name) => ({ name })) } : null,
  );
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    awb: {
      get: async () => ({ configured: true }),
      rpc,
      onChanged: (cb: () => void) => {
        changedListeners.push(cb);
        return () => {
          changedListeners = changedListeners.filter((l) => l !== cb);
        };
      },
    },
  };
}

describe('useAwbWorkspaceProjects 跨实例缓存', () => {
  beforeEach(() => {
    installAwbBridge(['default', 'kwork-repo-only']);
  });

  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    vi.resetModules();
  });

  it('第二个实例挂载时立刻 ready，不为一次网络往返干等', async () => {
    const first = renderHook(() => useAwbWorkspaceProjects(true));
    await waitFor(() => expect(first.result.current.status).toBe('ready'));
    first.unmount();

    // 首帧就要是 ready —— 这正是闸不再等待的原因。
    const second = renderHook(() => useAwbWorkspaceProjects(true));
    expect(second.result.current.status).toBe('ready');
    expect(second.result.current.projects.map((p) => p.name)).toEqual([
      'default',
      'kwork-repo-only',
    ]);

    // 仍然后台重拉，缓存只是起步值，不是终值。
    await waitFor(() => expect(rpc).toHaveBeenCalledTimes(4));
    second.unmount();
  });

  it('awb:changed（登录/登出/工作区增删）丢掉缓存，新实例重新从 loading 起步', async () => {
    const first = renderHook(() => useAwbWorkspaceProjects(true));
    await waitFor(() => expect(first.result.current.status).toBe('ready'));
    act(() => {
      changedListeners.forEach((cb) => cb());
    });
    first.unmount();

    installAwbBridge(['bob-project']);
    const second = renderHook(() => useAwbWorkspaceProjects(true));
    expect(second.result.current.status).not.toBe('ready');
    expect(second.result.current.projects).toEqual([]);

    await waitFor(() => expect(second.result.current.status).toBe('ready'));
    expect(second.result.current.projects.map((p) => p.name)).toEqual(['bob-project']);
    second.unmount();
  });
});
