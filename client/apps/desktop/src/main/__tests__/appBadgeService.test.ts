// Modified by the Kwork project.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type IpcHandler = (event: unknown, sessionId: unknown, intent?: unknown) => Promise<void> | void;

const registeredHandlers = new Map<string, IpcHandler>();
const setBadgeCount = vi.fn();
const dockSetBadge = vi.fn();
const flashFrame = vi.fn();
const setOverlayIcon = vi.fn();
const warn = vi.fn();
const onSessionAttentionMarked = vi.fn();
const onSessionAttentionCleared = vi.fn();
const webContentsSend = vi.fn();
const originalPlatform = process.platform;

vi.mock('electron', () => ({
  app: {
    setBadgeCount,
    dock: { setBadge: dockSetBadge },
  },
  ipcMain: {
    handle: (channel: string, handler: IpcHandler) => {
      registeredHandlers.set(channel, handler);
    },
  },
  BrowserWindow: {
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: { send: webContentsSend },
      },
    ],
  },
}));

vi.mock('../logger', () => ({
  createLogger: () => ({ warn }),
}));

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

async function freshService(platform: NodeJS.Platform = 'darwin') {
  vi.resetModules();
  registeredHandlers.clear();
  setPlatform(platform);
  const service = await import('../appBadgeService');
  service.initAppBadgeService({
    getWindow: () => ({
      isDestroyed: () => false,
      flashFrame,
      setOverlayIcon,
    } as never),
    onSessionAttentionMarked,
    onSessionAttentionCleared,
  });
  setBadgeCount.mockClear();
  dockSetBadge.mockClear();
  flashFrame.mockClear();
  setOverlayIcon.mockClear();
  onSessionAttentionMarked.mockClear();
  onSessionAttentionCleared.mockClear();
  return service;
}

beforeEach(() => {
  setBadgeCount.mockClear();
  dockSetBadge.mockClear();
  flashFrame.mockClear();
  setOverlayIcon.mockClear();
  warn.mockClear();
  onSessionAttentionMarked.mockClear();
  onSessionAttentionCleared.mockClear();
  webContentsSend.mockClear();
});

afterEach(() => {
  setPlatform(originalPlatform);
});

describe('appBadgeService', () => {
  it('macOS uses numeric Dock badge count and deduplicates sessions', async () => {
    const service = await freshService('darwin');

    service.markSessionNeedsAttention('s1');
    service.markSessionNeedsAttention('s1');
    service.markSessionNeedsAttention('s2');

    expect(service.getAttentionCount()).toBe(2);
    expect(service.hasSessionAttention('s1')).toBe(true);
    expect(service.hasSessionAttention('missing')).toBe(false);
    expect(setBadgeCount).toHaveBeenLastCalledWith(2);
    expect(dockSetBadge).toHaveBeenLastCalledWith('2');
    expect(onSessionAttentionMarked).toHaveBeenCalledTimes(2);
    expect(onSessionAttentionMarked).toHaveBeenNthCalledWith(1, 's1');
    expect(onSessionAttentionMarked).toHaveBeenNthCalledWith(2, 's2');
  });

  it('clears macOS badge when all sessions are read', async () => {
    const service = await freshService('darwin');

    service.markSessionNeedsAttention('s1');
    service.clearSessionAttention('s1');

    expect(service.getAttentionCount()).toBe(0);
    expect(setBadgeCount).toHaveBeenLastCalledWith(0);
    expect(dockSetBadge).toHaveBeenLastCalledWith('');
  });

  it('clears only app-level badges when focus resets all attention', async () => {
    const service = await freshService('darwin');
    service.markSessionNeedsAttention('s1');
    service.markSessionNeedsAttention('s2');

    service.clearAllSessionAttention();

    expect(service.getAttentionCount()).toBe(0);
    expect(setBadgeCount).toHaveBeenLastCalledWith(0);
    expect(dockSetBadge).toHaveBeenLastCalledWith('');
    expect(onSessionAttentionCleared).not.toHaveBeenCalled();
  });

  it('still reports an explicit session read after app-level badges were reset', async () => {
    const service = await freshService('darwin');
    service.markSessionNeedsAttention('s1');
    service.clearAllSessionAttention();
    onSessionAttentionCleared.mockClear();

    service.clearSessionAttention('s1');

    expect(service.getAttentionCount()).toBe(0);
    expect(onSessionAttentionCleared).toHaveBeenCalledTimes(1);
    // 未声明 intent 的清除按 passive 桥接(fail-safe):被动信号不允许吞未读报错。
    expect(onSessionAttentionCleared).toHaveBeenCalledWith('s1', 'passive');
  });

  it('Windows flashes taskbar while sessions need attention and stops after clear', async () => {
    const service = await freshService('win32');

    service.markSessionNeedsAttention('s1');
    service.clearSessionAttention('s1');

    expect(flashFrame).toHaveBeenNthCalledWith(1, true);
    expect(flashFrame).toHaveBeenLastCalledWith(false);
    expect(setOverlayIcon).toHaveBeenLastCalledWith(null, '');
  });

  it('clear IPC removes a session attention badge', async () => {
    const service = await freshService('darwin');
    service.markSessionNeedsAttention('s1');

    await registeredHandlers.get('notification:clear-session-attention')?.({}, 's1');

    expect(service.getAttentionCount()).toBe(0);
    expect(setBadgeCount).toHaveBeenLastCalledWith(0);
    expect(onSessionAttentionCleared).toHaveBeenCalledWith('s1', 'passive');
  });

  it('clear IPC reports explicit read acknowledgement even when the app badge is already clear', async () => {
    const service = await freshService('darwin');

    await registeredHandlers.get('notification:clear-session-attention')?.({}, 's1');

    expect(service.getAttentionCount()).toBe(0);
    expect(setBadgeCount).not.toHaveBeenCalled();
    expect(onSessionAttentionCleared).toHaveBeenCalledWith('s1', 'passive');
  });

  it('clear IPC forwards an explicit intent to the attention bridge', async () => {
    const service = await freshService('darwin');
    service.markSessionNeedsAttention('s1');

    await registeredHandlers.get('notification:clear-session-attention')?.({}, 's1', 'explicit');

    expect(service.getAttentionCount()).toBe(0);
    expect(onSessionAttentionCleared).toHaveBeenCalledWith('s1', 'explicit');
  });

  it('broadcasts session-attention-cleared to windows on every clear (remote-originated included)', async () => {
    const service = await freshService('darwin');
    service.markSessionNeedsAttention('s1');
    webContentsSend.mockClear();

    // 远程控制端经 device-link dispatch 打进同一个 clear handler:本机 renderer 的
    // sessionAttentionStore 靠这条广播同步清侧栏红绿点。
    await registeredHandlers.get('notification:clear-session-attention')?.({}, 's1', 'explicit');

    expect(webContentsSend).toHaveBeenCalledWith(
      service.SESSION_ATTENTION_CLEARED_CHANNEL,
      { sessionId: 's1', intent: 'explicit' },
    );
  });

  it('broadcasts even when the badge set has no entry (island may still hold unread)', async () => {
    const service = await freshService('darwin');
    webContentsSend.mockClear();

    service.clearSessionAttention('s1');

    expect(webContentsSend).toHaveBeenCalledWith(
      service.SESSION_ATTENTION_CLEARED_CHANNEL,
      { sessionId: 's1', intent: 'passive' },
    );
  });

  it('mark IPC adds a session attention badge', async () => {
    const service = await freshService('darwin');

    await registeredHandlers.get('notification:mark-session-attention')?.({}, 's1');

    expect(service.getAttentionCount()).toBe(1);
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);
    expect(dockSetBadge).toHaveBeenLastCalledWith('1');
  });
});

describe('appBadgeService · Team 收件箱未读', () => {
  it('adds the Team inbox unread total to the session attention count', async () => {
    const service = await freshService('darwin');
    service.markSessionNeedsAttention('s1');
    await registeredHandlers.get('notification:set-team-unread')?.({}, 3);
    expect(setBadgeCount).toHaveBeenLastCalledWith(4);
    expect(dockSetBadge).toHaveBeenLastCalledWith('4');
    expect(service.getAttentionCount()).toBe(1); // 会话「需要关注」本身不变
    await registeredHandlers.get('notification:set-team-unread')?.({}, 0);
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);
  });

  it('Windows flashes for Team unread and does not re-flash when the total is unchanged', async () => {
    const service = await freshService('win32');
    service.setTeamUnreadCount(2);
    service.setTeamUnreadCount(2);
    expect(flashFrame).toHaveBeenCalledTimes(1);
    expect(flashFrame).toHaveBeenLastCalledWith(true);
    service.setTeamUnreadCount(0);
    expect(flashFrame).toHaveBeenLastCalledWith(false);
  });

  it('without Team spaces (total 0) the badge only counts Solo sessions', async () => {
    const service = await freshService('darwin');
    await registeredHandlers.get('notification:set-team-unread')?.({}, 0);
    expect(setBadgeCount).not.toHaveBeenCalled();
    await registeredHandlers.get('notification:set-team-unread')?.({}, 'bad');
    expect(setBadgeCount).not.toHaveBeenCalled();
    service.markSessionNeedsAttention('s1');
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);
  });
});
