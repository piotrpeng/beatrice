/**
 * 「正在看的会话跑完不亮绿点」的跨平台接线回归。
 *
 * 侧栏完成绿点读的是灵动岛活动快照里的 `attention`;完成态是否挂 attention,取决于
 * `shouldSmartSuppressSession` —— 它要求 `appFocused && visibleSessionIds.has(id)`。
 * 所以台前会话上报(`agent-island:set-visible-session`)不只是 mac 岛面的事:非 mac
 * 平台若不注册这个 channel,Windows 上「用户正看着的会话跑完」会照挂绿点,必须切走
 * 再切回(路由变化触发的被动 ack)才消。本文件锁住「所有平台都收上报」+「上报后台前
 * 完成不产生未读」。
 *
 * 单开文件:initAgentIslandService 是模块级单例,和 service.test.ts 同进程会互相污染。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import type { AgentEvent } from '@cindy/maker-core';

import { AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL } from '../../../shared/agentIsland.js';
import { initAgentIslandService, type AgentIslandService } from '../service.js';

const mocks = vi.hoisted(() => ({
  ipcHandle: vi.fn(),
  browserWindowFromWebContents: vi.fn(),
  browserWindowGetAllWindows: vi.fn<() => BrowserWindow[]>(() => []),
  tapWindowBroadcast: vi.fn(),
  readLayoutPreferences: vi.fn(() => new Map()),
  readDetachedLayoutPreferences: vi.fn(() => []),
  writeLayoutPreference: vi.fn(),
  writeLayoutPreferences: vi.fn(),
  getSessionRowSnapshot: vi.fn(() => Promise.resolve(null)),
  showMessageBox: vi.fn(),
  showOpenDialog: vi.fn(),
  setBadgeCount: vi.fn(),
}));

vi.mock('electron', () => ({
  app: {
    getPreferredSystemLanguages: () => ['en'],
    getLocale: () => 'en',
    setBadgeCount: mocks.setBadgeCount,
    dock: { setBadge: vi.fn() },
  },
  BrowserWindow: {
    fromWebContents: mocks.browserWindowFromWebContents,
    getAllWindows: mocks.browserWindowGetAllWindows,
  },
  dialog: { showMessageBox: mocks.showMessageBox, showOpenDialog: mocks.showOpenDialog },
  ipcMain: { handle: mocks.ipcHandle },
  shell: { openExternal: vi.fn() },
  screen: {
    getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, internal: false }),
    getDisplayMatching: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, internal: false }),
    getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, internal: false }],
  },
}));

vi.mock('../../localDb/ipc/sessions.js', () => ({
  getSessionRowSnapshot: mocks.getSessionRowSnapshot,
}));

vi.mock('../layoutPreferenceStore.js', () => ({
  readAgentIslandDetachedLayoutPreferences: mocks.readDetachedLayoutPreferences,
  readAgentIslandLayoutPreferences: mocks.readLayoutPreferences,
  writeAgentIslandLayoutPreference: mocks.writeLayoutPreference,
  writeAgentIslandLayoutPreferences: mocks.writeLayoutPreferences,
}));

vi.mock('../../device-link/broadcast-tap.js', () => ({
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  tapWindowBroadcast: mocks.tapWindowBroadcast,
}));

function registeredIpcHandler(channel: string): (...args: unknown[]) => unknown {
  const call = mocks.ipcHandle.mock.calls.find(([registeredChannel]) => registeredChannel === channel);
  expect(call).toBeDefined();
  return call?.[1] as (...args: unknown[]) => unknown;
}

const focusedWindow = {
  isDestroyed: () => false,
  isFocused: () => true,
} as unknown as BrowserWindow;

function doneEvent(): AgentEvent {
  return { type: 'done', source: 'codex', data: { result: 'done' } };
}

let platformSpy: { mockRestore(): void } | null = null;
let service: AgentIslandService;

beforeAll(() => {
  platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  const initialized = initAgentIslandService({ getMainWindow: () => null });
  if (!initialized) throw new Error('initAgentIslandService returned null');
  service = initialized;
});

beforeEach(() => {
  service.resetRuntimeState();
  mocks.browserWindowFromWebContents.mockReset();
  mocks.browserWindowFromWebContents.mockReturnValue(null);
  mocks.browserWindowGetAllWindows.mockReset();
  mocks.browserWindowGetAllWindows.mockReturnValue([]);
  mocks.getSessionRowSnapshot.mockReset();
  mocks.getSessionRowSnapshot.mockResolvedValue(null);
  mocks.tapWindowBroadcast.mockReset();
});

afterAll(() => {
  service?.resetRuntimeState();
  platformSpy?.mockRestore();
  platformSpy = null;
});

describe('agent-island 台前会话上报（无原生岛平台）', () => {
  it('在非 mac 平台也注册可见会话 channel', () => {
    expect(mocks.ipcHandle).toHaveBeenCalledWith(
      AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL,
      expect.any(Function),
    );
  });

  it('用户正在看的会话跑完不产生未读绿点', async () => {
    // 窗口聚焦后上报台前会话(主进程按 sourceWindow.isFocused() 采纳)。
    service.setAppFocused(true);
    mocks.browserWindowFromWebContents.mockReturnValue(focusedWindow);
    await registeredIpcHandler(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL)({ sender: {} }, 's1');

    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'hi');
    service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());

    expect(service.getSessionActivitySnapshot('s1')).toMatchObject({
      phase: 'completed',
      attention: false,
    });
  });

  it('对照:未上报台前会话时完成仍挂未读(证明抑制来自上报)', () => {
    service.setAppFocused(true);
    service.handleUserPrompt({ sessionId: 's2', agentKind: 'codex' }, 'hi');
    service.handleAgentEvent({ sessionId: 's2', agentKind: 'codex' }, doneEvent());

    expect(service.getSessionActivitySnapshot('s2')).toMatchObject({
      phase: 'completed',
      attention: true,
    });
  });

  // 回归:窗口本来就有焦点时,Electron 仍可能再发一次 focus;若每次都清空
  // visibleSessionIds,渲染进程刚报上来的台前会话会被抹掉,用户正看着的会话跑完
  // 就被记成未读 → 侧栏绿点,必须切走再切回才消。
  it('窗口重复获得焦点不会抹掉已上报的台前会话', async () => {
    service.setAppFocused(true);
    mocks.browserWindowFromWebContents.mockReturnValue(focusedWindow);
    await registeredIpcHandler(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL)({ sender: {} }, 's3');
    // 再来一次 focus(模拟窗口重获焦点 / Electron 重复派发)
    service.setAppFocused(true);

    service.handleUserPrompt({ sessionId: 's3', agentKind: 'codex' }, 'hi');
    service.handleAgentEvent({ sessionId: 's3', agentKind: 'codex' }, doneEvent());

    expect(service.getSessionActivitySnapshot('s3')).toMatchObject({
      phase: 'completed',
      attention: false,
    });
  });

  it('失焦后重新聚焦会丢弃旧的台前会话,直到渲染进程重报', async () => {
    service.setAppFocused(true);
    mocks.browserWindowFromWebContents.mockReturnValue(focusedWindow);
    await registeredIpcHandler(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL)({ sender: {} }, 's4');
    // 失焦再聚焦:渲染进程还没重报前,旧的台前会话必须被丢弃,不能替用户没在看的
    // 会话抑制完成提醒。
    service.setAppFocused(false);
    service.setAppFocused(true);
    service.handleUserPrompt({ sessionId: 's4', agentKind: 'codex' }, 'hi');
    service.handleAgentEvent({ sessionId: 's4', agentKind: 'codex' }, doneEvent());

    expect(service.getSessionActivitySnapshot('s4')).toMatchObject({
      phase: 'completed',
      attention: true,
    });
  });

  // 回归:渲染进程的 onSessionDone 对台前会话也会触发(用于系统通知 / 角标),
  // 它会经 notificationMarkSessionAttention 打到灵动岛。app-badge 镜像若不做
  // 「用户正在看」判断,就会把刚被抑制掉的台前完成重新标成未读 → 侧栏绿点。
  it('正在看的会话完成后,app-badge 标记不会把它重新标成未读', async () => {
    service.setAppFocused(true);
    mocks.browserWindowFromWebContents.mockReturnValue(focusedWindow);
    await registeredIpcHandler(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL)({ sender: {} }, 's5');

    service.handleUserPrompt({ sessionId: 's5', agentKind: 'codex' }, 'hi');
    service.handleAgentEvent({ sessionId: 's5', agentKind: 'codex' }, doneEvent());
    // 渲染进程 onSessionDone → notificationMarkSessionAttention → 主进程镜像
    service.handleSessionAttentionMarked('s5');

    expect(service.getSessionActivitySnapshot('s5')).toMatchObject({
      phase: 'completed',
      attention: false,
    });
  });

  it('对照:后台会话完成后的 app-badge 标记照常点亮未读', async () => {
    service.setAppFocused(true);
    mocks.browserWindowFromWebContents.mockReturnValue(focusedWindow);
    await registeredIpcHandler(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL)({ sender: {} }, 'other');

    service.handleUserPrompt({ sessionId: 's6', agentKind: 'codex' }, 'hi');
    service.handleAgentEvent({ sessionId: 's6', agentKind: 'codex' }, doneEvent());
    service.handleSessionAttentionMarked('s6');

    expect(service.getSessionActivitySnapshot('s6')).toMatchObject({
      phase: 'completed',
      attention: true,
    });
  });
});
